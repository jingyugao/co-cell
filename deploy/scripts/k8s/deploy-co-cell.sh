#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$repo_root"

registry_endpoint="${COCELL_REGISTRY_ENDPOINT:-http://192.168.133.1:5001}"
if [[ ! "$registry_endpoint" =~ ^http://[^/]+$ ]]; then
  echo "COCELL_REGISTRY_ENDPOINT must be an HTTP registry origin" >&2
  exit 2
fi
registry_host="${registry_endpoint#http://}"
image_repository="${COCELL_IMAGE_REPOSITORY:-${registry_host}/co-cell}"
if [[ "$image_repository" != "${registry_host}/"* ]]; then
  echo "CoCell image repository must be on ${registry_host}" >&2
  exit 2
fi
image_tag="${COCELL_IMAGE_TAG:-}"
values_file="${COCELL_HELM_VALUES:-deploy/local/co-cell.values.yaml}"
kube_context="${COCELL_KUBE_CONTEXT:-k3s}"
namespace="${COCELL_NAMESPACE:-co-cell}"
release="${COCELL_HELM_RELEASE:-co-cell}"
chart="${COCELL_HELM_CHART:-./deploy/helm/co-cell}"
cellbox_enabled="${COCELL_CELLBOX_ENABLED:-1}"
case "$cellbox_enabled" in
  0|1) ;;
  *) echo "COCELL_CELLBOX_ENABLED must be 0 or 1" >&2; exit 2 ;;
esac
cellbox_profile="${CELLBOX_PROFILE:-}"
cellbox_template="${CELLBOX_TEMPLATE_ID:-}"
cellbox_revision="${CELLBOX_REVISION_ID:-}"

if [[ $# -gt 1 ]]; then
  echo "usage: $0 [IMAGE_TAG]" >&2
  exit 2
fi
if [[ $# -eq 1 ]]; then
  image_tag="$1"
fi
if [[ -z "$image_tag" ]]; then
  git_sha="$(git rev-parse --short=12 HEAD)"
  image_tag="k8s-$(date -u +%Y%m%d-%H%M%S)-${git_sha}"
fi

for command in curl docker helm git kubectl; do
  if ! command -v "$command" >/dev/null 2>&1; then
    echo "required command not found: $command" >&2
    exit 1
  fi
done
if [[ "$(curl --silent --output /dev/null --write-out '%{http_code}' --connect-timeout 3 --max-time 8 "${registry_endpoint}/v2/")" != 200 ]]; then
  echo "Docker registry is unavailable at ${registry_endpoint}" >&2
  exit 1
fi
if ! docker image inspect node:22.18.0-bookworm-slim >/dev/null 2>&1; then
  echo "Node 22.18.0 base image must be loaded locally before deploying; refusing a Docker Hub pull" >&2
  exit 1
fi
values_args=()
if [[ -f "$values_file" ]]; then
  values_args=(--values "$values_file")
elif [[ -n "${COCELL_HELM_VALUES:-}" ]]; then
  echo "Helm values file not found: $values_file" >&2
  exit 1
elif helm status "$release" --kube-context "$kube_context" --namespace "$namespace" >/dev/null 2>&1; then
  echo "Using values from the existing Helm release ${release}"
  values_args=(--reuse-values)
else
  echo "Create deploy/local/co-cell.values.yaml from deploy/helm/co-cell/values-k3s.example.yaml before the first install." >&2
  exit 1
fi
preview_args=()
mount_args=()
if [[ ! -d "$chart" ]]; then
  echo "Helm chart not found: $chart" >&2
  exit 1
fi
multi_api_args=()
agent_oss_args=()
if [[ "$cellbox_enabled" == 1 && -n "${COCELL_AGENT_OSS_BUCKET:-}" ]]; then
  agent_oss_args+=(--set-string "config.agentOssBucket=$COCELL_AGENT_OSS_BUCKET")
  if [[ -n "${OSS_ENDPOINT:-}" ]]; then agent_oss_args+=(--set-string "config.ossEndpoint=$OSS_ENDPOINT"); fi
  if [[ -n "${OSS_REGION:-}" ]]; then agent_oss_args+=(--set-string "config.ossRegion=$OSS_REGION"); fi
fi
hindsight_args=()
if [[ -n "${HINDSIGHT_API_URL+x}" ]]; then
  hindsight_args+=(--set-string "config.hindsightApiUrl=${HINDSIGHT_API_URL}")
fi
if [[ -n "${HINDSIGHT_BANK_ID:-}" ]]; then
  hindsight_args+=(--set-string "config.hindsightBankId=${HINDSIGHT_BANK_ID}")
fi
if [[ "$cellbox_enabled" == 1 && -v HINDSIGHT_SYNC_ENABLED ]]; then
  case "$HINDSIGHT_SYNC_ENABLED" in
    true|false) hindsight_args+=(--set "config.hindsightSyncEnabled=$HINDSIGHT_SYNC_ENABLED") ;;
    *) echo "HINDSIGHT_SYNC_ENABLED must be true or false" >&2; exit 2 ;;
  esac
fi
if [[ -n "${COCELL_MULTI_API:-}" ]]; then
  case "$COCELL_MULTI_API" in
    0)
      if [[ -n "${COCELL_API_REPLICAS:-}${COCELL_MULTI_API_BOOTSTRAP:-}" ]]; then
        echo "COCELL_API_REPLICAS and COCELL_MULTI_API_BOOTSTRAP require COCELL_MULTI_API=1" >&2
        exit 2
      fi
      multi_api_args+=(--set multiApi.enabled=false)
      ;;
    1)
      api_replicas="${COCELL_API_REPLICAS:-2}"
      if [[ -n "${COCELL_MULTI_API_BOOTSTRAP:-}" ]]; then
        case "$COCELL_MULTI_API_BOOTSTRAP" in
          0) ;;
          1)
            if [[ -n "${COCELL_API_REPLICAS:-}" && "$COCELL_API_REPLICAS" != 1 ]]; then
              echo "COCELL_MULTI_API_BOOTSTRAP=1 requires COCELL_API_REPLICAS=1 or unset" >&2
              exit 2
            fi
            api_replicas=1
            ;;
          *) echo "COCELL_MULTI_API_BOOTSTRAP must be 0 or 1" >&2; exit 2 ;;
        esac
      fi
      if [[ ! "$api_replicas" =~ ^[1-9][0-9]*$ ]]; then
        echo "COCELL_API_REPLICAS must be a positive integer" >&2
        exit 2
      fi
      multi_api_args+=(--set multiApi.enabled=true --set "multiApi.replicas=${api_replicas}")
      ;;
    *) echo "COCELL_MULTI_API must be 0 or 1" >&2; exit 2 ;;
  esac
elif [[ -n "${COCELL_API_REPLICAS:-}${COCELL_MULTI_API_BOOTSTRAP:-}" ]]; then
  echo "Set COCELL_MULTI_API=1 to configure API replicas or bootstrap mode" >&2
  exit 2
fi
if [[ "$cellbox_enabled" == 1 ]]; then
  mount_config="${COCELL_MOUNTS_CONFIG:-$repo_root/deploy/local/mounts.json}"
  if [[ -f "$mount_config" ]]; then
    uv run --no-project python "$repo_root/deploy/scripts/cellbox/mount_config.py" >/dev/null
    mount_args=(--values "$mount_config")
  elif [[ -n "${COCELL_MOUNTS_CONFIG:-}" ]]; then
    echo "Mount configuration file not found: $mount_config" >&2
    exit 1
  fi
  if [[ -n "${COCELL_PREVIEW_SUBDOMAINS:-}" ]]; then
    case "$COCELL_PREVIEW_SUBDOMAINS" in
      0) preview_args=(--set ingress.previewSubdomains=false) ;;
      1) preview_args=(--set ingress.previewSubdomains=true) ;;
      *) echo "COCELL_PREVIEW_SUBDOMAINS must be 0 or 1" >&2; exit 2 ;;
    esac
  fi
  if [[ -n "${COCELL_PREVIEW_TLS_SECRET_NAME:-}" ]]; then
    preview_args+=(--set-string "ingress.previewTlsSecretName=${COCELL_PREVIEW_TLS_SECRET_NAME}")
  fi
  if [[ -z "$cellbox_profile" ]]; then
    echo "Set CELLBOX_PROFILE to the Cellbox runtime profile" >&2
    exit 2
  fi
  if [[ ( -n "$cellbox_template" && -n "$cellbox_revision" ) || ( -z "$cellbox_template" && -z "$cellbox_revision" ) ]]; then
    echo "Set exactly one of CELLBOX_TEMPLATE_ID or CELLBOX_REVISION_ID" >&2
    exit 2
  fi
  cellbox_args=(--set-string "cellbox.profile=${cellbox_profile}")
  if [[ -n "${COCELL_CELLBOX_NAMESPACE:-}" ]]; then
    cellbox_args+=(--set-string "cellbox.runtimeNamespace=${COCELL_CELLBOX_NAMESPACE}")
  fi
  if [[ -n "$cellbox_template" ]]; then
    cellbox_args+=(--set-string "cellbox.templateId=${cellbox_template}" --set-string cellbox.revisionId=)
  else
    cellbox_args+=(--set-string cellbox.templateId= --set-string "cellbox.revisionId=${cellbox_revision}")
  fi
  if [[ -n "${COCELL_CELLBOX_ENABLED:-}" ]]; then cellbox_args+=(--set cellbox.enabled=true); fi
else
  cellbox_args=(--set cellbox.enabled=false)
fi

image="${image_repository}:${image_tag}"
dockerfile="${COCELL_WEB_DOCKERFILE:-$repo_root/deploy/web/Dockerfile}"
if [[ ! -f "$dockerfile" ]]; then echo "CoCell Dockerfile not found: $dockerfile" >&2; exit 2; fi
build_args=()
if [[ -n "${COCELL_DOCKER_BUILD_NETWORK:-}" ]]; then
  case "$COCELL_DOCKER_BUILD_NETWORK" in
    default|host|none) build_args+=(--network "$COCELL_DOCKER_BUILD_NETWORK") ;;
    *) echo "COCELL_DOCKER_BUILD_NETWORK must be default, host, or none" >&2; exit 2 ;;
  esac
fi
for proxy in HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy; do
  if [[ -n "${!proxy:-}" ]]; then build_args+=(--build-arg "$proxy"); fi
done
echo "Building ${image} for linux/amd64 with the local Docker cache"
docker build --platform linux/amd64 "${build_args[@]}" --file "$dockerfile" --tag "$image" .
bash deploy/scripts/k8s/test-web-startup.sh "$image"
echo "Publishing ${image} to ${registry_endpoint}"
digest="$(docker push "$image" | awk -v tag="${image_tag}:" '$1 == tag && $2 == "digest:" {print $3}')"
if [[ ! "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  echo "Docker push did not confirm the published image digest" >&2
  exit 1
fi
echo "Published ${image_repository}@${digest}"

echo "Upgrading Helm release ${release} in ${namespace}"
helm upgrade "$release" "$chart" \
  --kube-context "$kube_context" \
  --namespace "$namespace" \
  "${values_args[@]}" \
  "${preview_args[@]}" \
  "${multi_api_args[@]}" \
  "${mount_args[@]}" \
  "${cellbox_args[@]}" \
  "${agent_oss_args[@]}" \
  "${hindsight_args[@]}" \
  --set-string "image.repository=${image_repository}" \
  --set-string "image.tag=${image_tag}" \
  --set-string "image.digest=${digest}" \
  --atomic \
  --wait \
  --timeout 5m

kubectl --context "$kube_context" --namespace "$namespace" rollout status "deployment/${release}" --timeout=5m
echo "Deployed ${image_repository}@${digest}"
