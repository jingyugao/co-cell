{{- define "co-cell.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "co-cell.hostGatewayName" -}}
{{- printf "%s-host-gateway" (include "co-cell.fullname" . | trunc 50 | trimSuffix "-") -}}
{{- end -}}

{{- define "co-cell.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{- define "co-cell.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "co-cell.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "co-cell.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "co-cell.pvcName" -}}
{{- default (include "co-cell.fullname" .) .Values.persistence.existingClaim -}}
{{- end -}}

{{- define "co-cell.image" -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository .Values.image.tag -}}
{{- end -}}
{{- end -}}

{{- define "co-cell.cliSockets" -}}
{{- $root := required "Set oauthRelay.socketHostPath" .Values.oauthRelay.socketHostPath -}}
{{- if or (not (isAbs $root)) (eq $root "/") (ne $root (clean $root)) -}}
{{- fail "oauthRelay.socketHostPath must be a clean absolute directory" -}}
{{- end -}}
{{- range $mount := compact (list .Values.sharedDirectory.hostPath .Values.sharedDirectory.publisherHostPath) -}}
{{- $dir := clean $mount -}}
{{- if or (eq $dir "/") (hasPrefix (printf "%s/" $dir) (printf "%s/" $root)) (hasPrefix (printf "%s/" $root) (printf "%s/" $dir)) -}}
{{- fail "oauthRelay.socketHostPath must be separate from shared and publisher directories" -}}
{{- end -}}
{{- end -}}
{{- range $tool := list "lark-cli" "meegle" }}
- name: {{ $tool }}-socket
  hostPath:
    path: {{ printf "%s/%s" $root $tool | quote }}
    type: Directory
{{- end }}
{{- end -}}
