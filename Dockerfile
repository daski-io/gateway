# syntax=mirror.gcr.io/docker/dockerfile:1
# node:22-slim resolves to this bookworm image today; the explicit tag keeps
# the Debian package pin below valid if the alias moves to a newer Debian.
# The digest pins the base itself: the sandbox and production build the same
# commit days apart, so the base must not drift between them. To refresh it
# when the image scan flags the base, re-resolve the digest
# (`docker buildx imagetools inspect node:22-bookworm-slim`, the top-level
# Digest) and update this line. Docker Hub images, this base and the syntax
# frontend above, come through Google's mirror with the same digests:
# anonymous Docker Hub pulls from shared CI runners hit its rate limit.
FROM mirror.gcr.io/library/node:22-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d AS base
# Debian security updates for PCRE2, Perl, APT, PAM (CVE-2025-6020), zstd (CVE-2026-124851), zlib
# (CVE-2026-85091, CVE-2026-27171), util-linux (CVE-2026-53613, CVE-2026-13595, CVE-2026-27456) and
# glibc (CVE-2026-136270, CVE-2026-115819, CVE-2026-121758) in the Node image. The develop image scan
# (release-image.yml) fails on fixable MEDIUM+ findings.
# shadow-utils (CVE-2026-150246): login and passwd 1:4.13.1+dfsg1-0+deb12u1.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libpcre2-8-0=10.42-1+deb12u2 perl-base=5.36.0-7+deb12u4 \
    apt=2.6.2 libapt-pkg6.0=2.6.2 \
    libpam0g=1.5.2-6+deb12u3 libpam-modules=1.5.2-6+deb12u3 libpam-modules-bin=1.5.2-6+deb12u3 \
    libpam-runtime=1.5.2-6+deb12u3 \
    libzstd1=1.5.4+dfsg2-5+deb12u1 zlib1g=1:1.2.13.dfsg-1+deb12u1 \
    bsdutils=1:2.38.1-5+deb12u4 libblkid1=2.38.1-5+deb12u4 libmount1=2.38.1-5+deb12u4 \
    libsmartcols1=2.38.1-5+deb12u4 libuuid1=2.38.1-5+deb12u4 mount=2.38.1-5+deb12u4 \
    util-linux=2.38.1-5+deb12u4 util-linux-extra=2.38.1-5+deb12u4 \
    libc6=2.36-9+deb12u15 libc-bin=2.36-9+deb12u15 \
    login=1:4.13.1+dfsg1-0+deb12u1 passwd=1:4.13.1+dfsg1-0+deb12u1 \
 && rm -rf /var/lib/apt/lists/*

FROM base AS builder
WORKDIR /app
ARG RAILWAY_GIT_COMMIT_SHA
ARG SOURCE_SHA=$RAILWAY_GIT_COMMIT_SHA
ENV SOURCE_SHA=$SOURCE_SHA

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
COPY Dockerfile railway.json ./
RUN npm run build

RUN npm prune --omit=dev

FROM base AS runtime
WORKDIR /app

COPY package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# The runtime executes prebuilt JavaScript only (railway.json starts
# `node dist/index.js`). Removing npm/npx drops the package manager's bundled
# dependencies, which carry most of the base image's fixable advisories.
RUN rm -rf /usr/local/lib/node_modules/npm \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx

ARG RAILWAY_GIT_COMMIT_SHA
ARG SOURCE_SHA=$RAILWAY_GIT_COMMIT_SHA
ENV RELEASE_SOURCE_SHA=$SOURCE_SHA
ENV NODE_ENV=production
EXPOSE 3000
USER node
CMD ["node", "dist/index.js"]
