# Pavillion Docker Image
# Multi-stage build for production deployment
#
# Stages:
#   - pgdg-keyring: Takes the PostgreSQL apt signing key from Debian's
#     postgresql-common and verifies its fingerprint
#   - development: For docker-compose.dev.yml with hot-reload
#   - builder: Builds frontend assets for production
#   - production: Final production image

# ==============================================================================
# Stage: PostgreSQL apt keyring
# ==============================================================================
# The pgdg signing key comes from the copy Debian ships in postgresql-common, so
# the build needs no download from www.postgresql.org. gnupg is used only to
# check the fingerprint, in this throwaway stage, and stays out of the shipped
# images; development and production copy only the keyring. (Installing
# postgresql-common itself in the final image would also bring pg_wrapper and
# the cluster tools, which the client-only images do not need.)
FROM node:24-trixie-slim AS pgdg-keyring

ARG PGDG_KEY_FINGERPRINT=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8

RUN apt-get update && apt-get install -y --no-install-recommends \
    gnupg \
    postgresql-common \
    && actual="$(gpg --show-keys --with-colons /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg | awk -F: '/^fpr:/ {print $10; exit}')" \
    && if [ "$actual" != "$PGDG_KEY_FINGERPRINT" ]; then \
        echo "pgdg keyring fingerprint mismatch: expected $PGDG_KEY_FINGERPRINT, got ${actual:-none}" >&2; exit 1; \
    fi \
    && install -D -m 0644 /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg /usr/share/keyrings/postgresql-archive-keyring.gpg

# ==============================================================================
# Stage: Development (for docker-compose.dev.yml)
# ==============================================================================
FROM node:24-trixie AS development

WORKDIR /app

# Install dumb-init for proper signal handling and postgresql-client for backups
# Add PostgreSQL APT repository to get version 17 client tools
COPY --from=pgdg-keyring /usr/share/keyrings/postgresql-archive-keyring.gpg /usr/share/keyrings/
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && echo "deb [signed-by=/usr/share/keyrings/postgresql-archive-keyring.gpg] http://apt.postgresql.org/pub/repos/apt trixie-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends \
    dumb-init \
    postgresql-client-17 \
    && rm -rf /var/lib/apt/lists/*

# Copy package files and install ALL dependencies (including devDependencies)
COPY package*.json ./
RUN npm ci

# Copy unified entrypoint script
COPY bin/entrypoint.sh ./entrypoint.sh
RUN chmod +x /app/entrypoint.sh

# Source code will be mounted as volume - no COPY needed
# Config files mounted separately for flexibility

ENV NODE_ENV=development

# Backend (3000) and Vite dev server (5173)
EXPOSE 3000 5173

# Use dumb-init for proper signal handling, then unified entrypoint
ENTRYPOINT ["dumb-init", "--", "/app/entrypoint.sh"]

# ==============================================================================
# Stage 1: Build stage
# ==============================================================================
FROM node:24-trixie AS builder

WORKDIR /app

# Copy package files for dependency installation
COPY package*.json ./

# Install all dependencies (including devDependencies for building frontend)
RUN npm ci

# Copy source code and configuration
COPY src/ ./src/
COPY migrations/ ./migrations/
COPY config/default.yaml config/production.yaml config/custom-environment-variables.yaml ./config/
COPY tsconfig.json vite.config.ts vite.widget-sdk.config.ts ./

# Build all frontend assets (client, site, widget app, and widget SDK)
# The commit SHA arg ensures this layer is never served from cache,
# so CSS and JS bundles are always built together from the same source.
ARG BUILD_SHA
RUN npm run build

# ==============================================================================
# Stage 2: Production runtime
# ==============================================================================
FROM node:24-trixie-slim AS production

# Install required system packages
# - ca-certificates: TLS trust store for outbound HTTPS at runtime
# - dumb-init: proper signal handling for Node.js in containers
# - postgresql-client-17: provides pg_dump/pg_restore for the worker's backup job
#   (must match the postgres:17 server version; pulled from the pgdg apt repo,
#   whose signing key comes from the pgdg-keyring stage, taken from
#   Debian's postgresql-common and fingerprint-checked there). Its ELF binaries
#   live in /usr/lib/postgresql/17/bin and reach PATH through /usr/local/bin
#   symlinks made by the Perl purge step before USER pavillion, not through
#   the Perl wrapper entries the package's dependencies put in /usr/bin.
COPY --from=pgdg-keyring /usr/share/keyrings/postgresql-archive-keyring.gpg /usr/share/keyrings/
#
# Security updates. Two separate defects kept fixed Debian packages out of the
# image, and both fail silently:
# - The RUN below is served from the build cache until the base image digest
#   changes, so a rebuild re-ships whatever apt resolved the first time.
#   APT_REFRESH busts that cache. It is caller-supplied, and CI passes the UTC
#   date (release_docker_images.yaml): a daily value picks up a Debian fix
#   within a day without paying a full apt round-trip, and re-running every
#   later layer, on every commit. Leave it unset locally to keep the cache;
#   pass any new value (e.g. --build-arg APT_REFRESH=$(date -u +%F)) to refresh.
#   It must be declared in this stage: an ARG in another stage does not reach
#   this layer's cache key, which is why the builder's BUILD_SHA never did.
# - apt-get install only upgrades a package already in the base image when a
#   requested package needs a newer one, so even an uncached build shipped
#   stale base libraries (liblzma5, libpcre2-8-0). apt-get upgrade fixes that.
ARG APT_REFRESH
RUN echo "apt refresh: ${APT_REFRESH:-cached}" \
    && echo "deb [signed-by=/usr/share/keyrings/postgresql-archive-keyring.gpg] http://apt.postgresql.org/pub/repos/apt trixie-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends \
    ca-certificates \
    dumb-init \
    postgresql-client-17 \
    && rm -rf /var/lib/apt/lists/*

# Create non-root user for security
RUN groupadd --gid 1001 pavillion \
    && useradd --uid 1001 --gid pavillion --shell /bin/bash --create-home pavillion

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install production dependencies only (tsx is now in dependencies), then
# remove npm, npx and corepack in the same layer. The entrypoint starts the
# app and runs migrations with node_modules/.bin/tsx, so nothing at runtime
# needs them, and the copies bundled with the base image carry their own
# dependency tree that the lockfile does not pin.
RUN npm ci --omit=dev && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# Copy built frontend assets from builder stage
COPY --from=builder /app/dist ./dist

# Copy TypeScript source files (tsx runs TypeScript directly)
COPY --from=builder /app/src ./src

# Copy migrations (TypeScript files - dynamically imported by tsx)
COPY --from=builder /app/migrations ./migrations

# Copy configuration files
COPY --from=builder /app/config ./config
COPY --from=builder /app/tsconfig.json ./

# Copy entrypoint script and make it executable
COPY bin/entrypoint.sh ./
COPY bin/pavillion ./bin/pavillion
RUN chmod +x /app/entrypoint.sh

# Create directories for runtime data
RUN mkdir -p /app/storage/media /app/logs \
    && chown -R pavillion:pavillion /app

# Remove Perl from the shipped image. postgresql-client-17 depends on
# postgresql-client-common, whose pg_wrapper (the /usr/bin/pg_dump, pg_restore
# and psql entries) is a Perl script, and that pulls in the Perl interpreter
# and modules; the base image also ships perl-base, which is Essential. Nothing
# at runtime uses Perl: the entrypoint is shell plus tsx, and the PostgreSQL
# binaries are ELF. So the PATH entries are replaced by symlinks to those
# binaries in /usr/local/bin (ahead of /usr/bin on PATH for the pavillion user
# and for docker exec), and the wrapper package and every Perl package are
# force-purged.
#
# - This must stay the last root-executed step. The purge leaves dpkg with
#   unmet dependencies (postgresql-client-17, debconf, init-system-helpers),
#   so apt, debconf and maintainer scripts are unusable afterwards; any
#   package step added below it would fail or quietly bring Perl back. Add
#   package work above this RUN instead.
# - The image is therefore not supported as a FROM base for derived images:
#   build from the intact base instead. postgresql-client-17 stays recorded in
#   /var/lib/dpkg/status, so image scanners still see the client.
# - postgresql-client-common is purged first, on its own, while Perl is still
#   present, because its removal scripts may need Perl or debconf.
# - The Perl list is computed rather than written out, and the purge runs only
#   when it is non-empty: on a future base with no Perl this step is a no-op,
#   not a grep or dpkg failure. A dependency --force-depends and
#   --force-remove-essential cannot override fails the build here, loudly.
#
# Guards, in the same RUN so they cannot be cached apart from the purge:
# - Client record check: fails unless dpkg still records postgresql-client-17.
#   It keeps the client visible to image scanners, and it keeps the package
#   guard honest: the post-purge listing is read once, under its own failure
#   check, so a dpkg database the purge broke fails the build instead of
#   yielding an empty listing that every "no Perl" check would pass.
# - Package guard: fails if that listing still holds any Perl package. Its
#   pattern is deliberately broader than the purge pattern, so a Perl package
#   the purge does not name (a renamed module package, say) fails the build
#   instead of shipping.
# - Filesystem guard: fails if a Perl interpreter is still in /usr/bin,
#   whatever dpkg believes (e.g. one left by a package not named perl), if
#   any perl is still on PATH elsewhere, or if a /usr/bin pg_dump, pg_restore
#   or psql entry survives the wrapper purge, which would mean the wrapper
#   package was not the one that owned them.
# - Smoke check: runs pg_dump, pg_restore and psql by bare name and requires
#   major 17. That proves PATH, the client version the postgres:17 server
#   needs, and that every shared library still resolves (a missing one fails
#   exec).
RUN ln -s /usr/lib/postgresql/17/bin/pg_dump /usr/lib/postgresql/17/bin/pg_restore /usr/lib/postgresql/17/bin/psql /usr/local/bin/ \
    && dpkg --purge --force-depends postgresql-client-common \
    && perl_packages="$(dpkg-query -W -f='${binary:Package}\n' | grep -E '^(perl|perl-base|perl-modules-.*|libperl.*|lib.*-perl)(:.*)?$' || true)" \
    && if [ -n "$perl_packages" ]; then \
        dpkg --purge --force-remove-essential --force-depends $perl_packages; \
    fi \
    && if ! installed="$(dpkg-query -W -f='${binary:Package}\n')"; then \
        echo "dpkg-query cannot list packages after the purge" >&2; exit 1; \
    fi \
    && if ! dpkg-query -W postgresql-client-17 >/dev/null; then \
        echo "postgresql-client-17 is no longer recorded by dpkg" >&2; exit 1; \
    fi \
    && if printf '%s\n' "$installed" | grep -Eq '^(perl|perl-.*|lib.*perl.*)(:.*)?$'; then \
        echo "Perl packages remain after the purge:" >&2; \
        printf '%s\n' "$installed" | grep -E '^(perl|perl-.*|lib.*perl.*)(:.*)?$' >&2; \
        exit 1; \
    fi \
    && for f in /usr/bin/perl /usr/bin/perl5* /usr/bin/pg_dump /usr/bin/pg_restore /usr/bin/psql; do \
        if [ -e "$f" ] || [ -L "$f" ]; then echo "$f remains on disk after the purge" >&2; exit 1; fi; \
    done \
    && if command -v perl >/dev/null; then \
        echo "perl is still on PATH: $(command -v perl)" >&2; exit 1; \
    fi \
    && for b in pg_dump pg_restore psql; do \
        "$b" --version | grep -q ' 17\.' || { echo "$b is not major 17" >&2; exit 1; }; \
    done

# Switch to non-root user
USER pavillion

# Environment variables (can be overridden at runtime)
ENV NODE_ENV=production
ENV PORT=3000

# Expose the application port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD node -e "fetch('http://localhost:3000/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"

# Use dumb-init as entrypoint for proper signal handling
# The entrypoint script handles database wait, migrations, and app startup
ENTRYPOINT ["dumb-init", "--", "/app/entrypoint.sh"]

# No CMD needed - entrypoint.sh starts the application
