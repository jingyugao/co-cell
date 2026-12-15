FROM ghcr.io/oras-project/oras:v1.3.0 AS oras
FROM node:22.18.0-bookworm-slim

WORKDIR /app
COPY --from=oras /bin/oras /usr/local/bin/oras
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git tar util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable
RUN npm install --global @lark-project/meegle@1.0.20 @larksuite/cli@1.0.89 \
  && test -x /usr/local/lib/node_modules/@larksuite/cli/bin/lark-cli \
  && test -x "/usr/local/lib/node_modules/@lark-project/meegle/bin/meegle-linux-$(node -p process.arch)"

# Fetch registry packages from the lockfile before copying application source.
# The persistent BuildKit store makes repeated builds work offline when neither
# package.json nor pnpm-lock.yaml changes. Local file dependencies are copied
# in the next layer because pnpm packages their source into node_modules.
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=swarm-hive-pnpm-store,target=/pnpm/store,sharing=locked \
  pnpm fetch --frozen-lockfile

COPY packages ./packages
RUN --mount=type=cache,id=swarm-hive-pnpm-store,target=/pnpm/store,sharing=locked \
  pnpm install --offline --frozen-lockfile

# Cached packages can be root-only. Fix the image after unmounting the pnpm store.
RUN find node_modules ! -perm -004 -exec chmod a+rX {} +

# The API and Gateway run as UID 1000. Source files can have mode 0600.
COPY --chown=1000:1000 . .
RUN pnpm build

ENV NODE_ENV=production
ENV PORT=3001
EXPOSE 3001
CMD ["pnpm", "start"]
