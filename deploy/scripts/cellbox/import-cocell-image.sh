#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
if [[ $# -ne 0 ]]; then
  echo "usage: COCELL_MOUNTED_BASE_IMAGE=REPOSITORY@sha256:DIGEST $0" >&2
  exit 2
fi
kube_context="${COCELL_KUBE_CONTEXT:-k3s}"
namespace="${COCELL_CELLBOX_NAMESPACE:-cell-box}"
release="${COCELL_CELLBOX_RELEASE:-cellbox}"
cellbox_source="${CELLBOX_SOURCE_DIR:?Set CELLBOX_SOURCE_DIR to the Cellbox source directory}"
profile_id="${CELLBOX_PROFILE:?Set CELLBOX_PROFILE to the Cellbox runtime profile}"
shared_enabled="$(uv run --no-project python "$repo_root/deploy/scripts/cellbox/mount_config.py")"

image_tag="${COCELL_SANDBOX_IMAGE_TAG:-v0.0.1}"
if [[ ! "$image_tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "COCELL_SANDBOX_IMAGE_TAG must use vMAJOR.MINOR.PATCH, for example v0.0.1" >&2
  exit 2
fi

immutable_image="${COCELL_MOUNTED_BASE_IMAGE:?Set COCELL_MOUNTED_BASE_IMAGE to the user image digest}"
if [[ ! "$immutable_image" =~ ^[^[:space:]@]+@sha256:[a-f0-9]{64}$ || "$shared_enabled" != 1 ]]; then
  echo "CoCell Sandbox requires an immutable user image and an enabled shared release directory" >&2
  exit 2
fi

kubectl --context "$kube_context" get crd cellboxes.cellbox.jingyugao.github.io -o json |
  jq -e '.spec.versions[] | select(.name == "v1alpha1") | .schema.openAPIV3Schema.properties.spec.properties.guestBinaryHostPath' >/dev/null || {
    echo "Deploy the Cellbox server and CRD with mounted Guest support first" >&2
    exit 1
  }

profile_patch="$(helm get values "$release" --kube-context "$kube_context" --namespace "$namespace" --all --output json |
  uv run --no-project python "$repo_root/deploy/scripts/cellbox/patch-cocell-profile.py" "$profile_id" "$immutable_image" "$repo_root/deploy/box-wrap/profile.sample.json")"
if [[ "$profile_patch" == "{}" ]]; then
  echo "Cellbox profile ${profile_id} already has the requested runtime configuration"
else
  echo "Updating Cellbox profile ${profile_id} with the requested runtime configuration"
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' EXIT
  chmod 700 "$work"
  printf '%s' "$profile_patch" > "$work/profile.json"
  chmod 600 "$work/profile.json"
  helm upgrade "$release" "$cellbox_source/charts/cellbox" \
    --kube-context "$kube_context" --namespace "$namespace" --reuse-values \
    --values "$work/profile.json" --wait --timeout 10m
fi

echo "Importing one immutable template revision for ${immutable_image}"
uv run --no-project python "$repo_root/deploy/scripts/cellbox/bootstrap-template.py" "$immutable_image"
