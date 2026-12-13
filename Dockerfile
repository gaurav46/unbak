# syntax=docker/dockerfile:1.7

# Multi-stage distroless container image for unbak-server and unbak-worker.
#
# Targets:
#   - unbak-server: Control-plane Axum HTTP API server (port 8080)
#   - unbak-worker: Stateless partition worker (zero inbound ports)
#
# Both targets run as non-root UID/GID 65532:65532 on gcr.io/distroless/cc-debian12:nonroot
# and are compatible with readOnlyRootFilesystem: true and dropped ALL capabilities.

ARG RUST_VERSION=1.100.0
ARG RUST_IMAGE=rust:${RUST_VERSION}-bookworm

FROM ${RUST_IMAGE} AS builder

WORKDIR /src

# Copy workspace manifests, crates, and SQL migrations (embedded by unbak-server).
# Omit rust-toolchain.toml because the base image pins Rust ${RUST_VERSION} and does not need rustfmt/clippy.
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY migrations ./migrations

FROM builder AS build-server
ARG TARGETARCH
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,target=/src/target,id=unbak-server-target-${TARGETARCH},sharing=locked \
    mkdir -p /out \
    && cargo build --release --locked --bin unbak-server \
    && cp /src/target/release/unbak-server /out/unbak-server \
    && strip /out/unbak-server

FROM builder AS build-worker
ARG TARGETARCH
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,target=/src/target,id=unbak-worker-target-${TARGETARCH},sharing=locked \
    mkdir -p /out \
    && cargo build --release --locked --bin unbak-worker \
    && cp /src/target/release/unbak-worker /out/unbak-worker \
    && strip /out/unbak-worker

FROM gcr.io/distroless/cc-debian12:nonroot AS unbak-server

LABEL org.opencontainers.image.source="https://github.com/gaurav46/unbak" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.title="unbak-server" \
      org.opencontainers.image.description="unbak control-plane HTTP API server"

COPY --from=build-server /out/unbak-server /usr/local/bin/unbak-server

USER 65532:65532
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/unbak-server"]

FROM gcr.io/distroless/cc-debian12:nonroot AS unbak-worker

LABEL org.opencontainers.image.source="https://github.com/gaurav46/unbak" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.title="unbak-worker" \
      org.opencontainers.image.description="unbak stateless partition worker"

COPY --from=build-worker /out/unbak-worker /usr/local/bin/unbak-worker

USER 65532:65532

ENTRYPOINT ["/usr/local/bin/unbak-worker"]
