# agent-drafthold: one image, three roles (M15 D12). Node 24 runs the TypeScript sources directly.
# Build from the repository root:  docker build -f deploy/Dockerfile -t agent-drafthold .
# Base pinned by digest (M16 V11); bump the tag and digest together.
FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared-core/package.json packages/shared-core/
COPY packages/shared-ui/package.json packages/shared-ui/
COPY packages/shared-audit-format/package.json packages/shared-audit-format/
COPY packages/core/package.json packages/core/
COPY packages/policy/package.json packages/policy/
COPY packages/ui/package.json packages/ui/
COPY packages/gate/package.json packages/gate/
# Production dependencies of the gate and its workspace packages only.
RUN pnpm install --frozen-lockfile --prod --filter "@drafthold/gate..." --config.confirmModulesPurge=false

FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
ENV NODE_ENV=production
# V11: take Alpine's security fixes released after the base image, and drop npm and corepack, which the
# runtime never uses (their bundled dependencies were most of the image scan's findings).
RUN apk upgrade --no-cache \
 && rm -r /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
 && rm /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
COPY --from=deps /app ./
COPY packages/shared-core/src packages/shared-core/src
COPY packages/shared-ui/src packages/shared-ui/src
COPY packages/shared-audit-format/src packages/shared-audit-format/src
COPY packages/core/src packages/core/src
COPY packages/policy/src packages/policy/src
COPY packages/ui/src packages/ui/src
COPY packages/gate/src packages/gate/src
COPY packages/gate/db packages/gate/db
COPY LICENSE ./
RUN ln -s /app/packages/gate/src/cli/bin.ts /usr/local/bin/drafthold && chmod +x packages/gate/src/cli/bin.ts
USER node
EXPOSE 8080
# No image-wide HEALTHCHECK: the worker role has no HTTP. Serving roles check GET /healthz (see compose).
ENTRYPOINT ["drafthold"]
CMD ["help"]
