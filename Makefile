.PHONY: prepare-cocell-harness pack-cocell-harness build-cocell-harness-image publish-cocell-harness build up start down restart logs ps deploy-co-cell deploy-cellbox-server deploy-cocell-sandbox deploy-cocell-sandbox-legacy deploy-all

COMPOSE := docker compose
SERVICE := swarm-hive
build:
	$(COMPOSE) build $(SERVICE)

rebuild: build

up: build
	$(COMPOSE) up -d

start:
	$(COMPOSE) start

down:
	$(COMPOSE) down

restart: build
	$(COMPOSE) up -d

logs:
	$(COMPOSE) logs -f $(SERVICE)

ps:
	$(COMPOSE) ps

prepare-cocell-harness:
	uv run --no-project python deploy/scripts/cellbox/harness_release.py prepare

pack-cocell-harness:
	uv run --no-project python deploy/scripts/cellbox/harness_release.py pack --output "$(or $(COCELL_HARNESS_BUNDLE),deploy/box-wrap/artifacts/cocell-harness.tar.gz)"

build-cocell-harness-image:
	uv run --no-project python deploy/scripts/cellbox/harness_release.py image "$(or $(COCELL_HARNESS_BUNDLE),deploy/box-wrap/artifacts/cocell-harness.tar.gz)" --image "$(or $(COCELL_HARNESS_IMAGE),cocell-harness:dev)"

publish-cocell-harness:
	@test -n "$(COCELL_HARNESS_SHARED_ROOT)" -a -n "$(COCELL_HARNESS_SHA256)" || { echo "Set COCELL_HARNESS_SHARED_ROOT and COCELL_HARNESS_SHA256"; exit 2; }
	uv run --no-project python deploy/scripts/cellbox/harness_release.py publish "$(or $(COCELL_HARNESS_BUNDLE),deploy/box-wrap/artifacts/cocell-harness.tar.gz)" --shared-root "$(COCELL_HARNESS_SHARED_ROOT)" --sha256 "$(COCELL_HARNESS_SHA256)"

ifneq ($(COCELL_DEPLOY_ENV_LOADED),1)
deploy-co-cell deploy-cellbox-server deploy-cocell-sandbox deploy-cocell-sandbox-legacy deploy-all:
	node deploy/scripts/with-env.mjs $(MAKE) COCELL_DEPLOY_ENV_LOADED=1 $@
else
deploy-co-cell:
	deploy/scripts/k8s/deploy-co-cell.sh

deploy-cellbox-server:
	@test -n "$${CELLBOX_SOURCE_DIR:-}" || { echo "Set CELLBOX_SOURCE_DIR to the Cellbox source directory" >&2; exit 2; }
	@test -n "$${COCELL_REGISTRY_ENDPOINT:-}" || { echo "Set COCELL_REGISTRY_ENDPOINT to the local HTTP registry origin" >&2; exit 2; }
	@test -n "$${COCELL_CELLBOX_NODE_NAME:-}" || { echo "Set COCELL_CELLBOX_NODE_NAME to the dedicated Cellbox runtime node" >&2; exit 2; }
	@test -n "$${CELLBOX_PROFILE:-}" || { echo "Set CELLBOX_PROFILE to the configured Cellbox runtime profile" >&2; exit 2; }
	@test -z "$${COCELL_CELLBOX_STORAGE_HOST_PATH:-}" -o -z "$${COCELL_CELLBOX_STORAGE_CLAIM:-}" || { echo "Configure only one Cellbox storage hostPath or claim" >&2; exit 2; }
	uv run --no-project python deploy/scripts/k8s/deploy-cellbox-server.py "$$CELLBOX_SOURCE_DIR"

.PHONY: check-cocell-sandbox-inputs
check-cocell-sandbox-inputs:
	@test -n "$${COCELL_MOUNTED_BASE_IMAGE:-}" || { echo "Set COCELL_MOUNTED_BASE_IMAGE to the user image digest" >&2; exit 2; }
	@test -n "$${CELLBOX_PROFILE:-}" -a -n "$${CELLBOX_CLIENT_ID:-}" || { echo "Set CELLBOX_PROFILE and CELLBOX_CLIENT_ID" >&2; exit 2; }
	@test -n "$${COCELL_SANDBOX_IMAGE_TAG:-}" || { echo "Set COCELL_SANDBOX_IMAGE_TAG to a new vMAJOR.MINOR.PATCH version" >&2; exit 2; }
	@test -n "$${CELLBOX_TEMPLATE_ID:-}$${CELLBOX_REVISION_ID:-}" -o "$${COCELL_CELLBOX_CREATE_TEMPLATE:-0}" = 1 || { echo "Set a template/revision selector or explicitly opt into first template creation" >&2; exit 2; }
	@if test -n "$${CELLBOX_TEMPLATE_ID:-}" && test -n "$${CELLBOX_REVISION_ID:-}"; then echo "Set at most one template/revision selector" >&2; exit 2; fi
	@if test "$${COCELL_CELLBOX_CREATE_TEMPLATE:-0}" = 1 && test -n "$${CELLBOX_TEMPLATE_ID:-}$${CELLBOX_REVISION_ID:-}"; then echo "Use selectors or create a new template family, not both" >&2; exit 2; fi

deploy-cocell-sandbox: check-cocell-sandbox-inputs
	uv run --no-project python deploy/scripts/cellbox/bootstrap-template.py "$$COCELL_MOUNTED_BASE_IMAGE" --publish-harness

deploy-cocell-sandbox-legacy: check-cocell-sandbox-inputs
	@test -n "$${CELLBOX_SOURCE_DIR:-}" || { echo "Set CELLBOX_SOURCE_DIR to the Cellbox source directory" >&2; exit 2; }
	deploy/scripts/cellbox/import-cocell-image.sh

deploy-all:
	@test -n "$${CELLBOX_SOURCE_DIR:-}" || { echo "Set CELLBOX_SOURCE_DIR to the Cellbox source directory" >&2; exit 2; }
	deploy/scripts/k8s/deploy-stack.sh all
endif
