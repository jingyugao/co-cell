FROM node:22.18.0-bookworm-slim@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e

# cocell_runtime is a named local context containing only the verified Harness's Claude binary.
COPY --from=cocell_runtime --chmod=0755 /claude /usr/local/bin/claude
COPY --chmod=0755 agent-build-cli.mjs /usr/local/lib/co-cell/agent-build-cli.mjs
RUN ln -s /usr/local/lib/co-cell/agent-build-cli.mjs /usr/local/bin/co-cell \
    && ln -s /usr/local/lib/co-cell/agent-build-cli.mjs /usr/local/bin/cocell \
    && claude --version

ENV CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
WORKDIR /draft
