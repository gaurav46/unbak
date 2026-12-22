# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e

# Multi-stage distroless container image for unbak-server and unbak-worker.
#
# Targets:
#   - unbak-server: Control-plane Axum HTTP API server (port 8080)
#   - unbak-worker: Stateless partition worker (zero inbound ports)
#
# Both targets run as non-root UID/GID 65532:65532 on gcr.io/distroless/cc-debian12:nonroot
# and are compatible with readOnlyRootFilesystem: true and dropped ALL capabilities.

ARG RUST_IMAGE=rust:1.100.0-bookworm@sha256:75d26c23c24cc6ea1cdabf0714a6bff8fd7bf3248716043fd7ae86dac7f41b94
ARG CARGO_CHEF_VERSION=0.1.78

FROM ${RUST_IMAGE} AS chef
ARG CARGO_CHEF_VERSION
WORKDIR /src
RUN cargo install cargo-chef --version "${CARGO_CHEF_VERSION}" --locked \
    && rm -rf /usr/local/cargo/registry /usr/local/cargo/git

FROM chef AS planner
# Copy workspace manifests and crates.
# Omit rust-toolchain.toml because the base image pins Rust 1.100.0 and does not need rustfmt/clippy.
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo chef prepare --recipe-path recipe.json

# Cook external dependencies into stage filesystem layers (not BuildKit cache mounts)
# so type=gha,mode=max exports and restores compiled crates across ephemeral runners.
FROM chef AS cacher-server
COPY --from=planner /src/recipe.json recipe.json
RUN cargo chef cook --release --locked --bin unbak-server --recipe-path recipe.json

FROM chef AS cacher-worker
COPY --from=planner /src/recipe.json recipe.json
RUN cargo chef cook --release --locked --bin unbak-worker --recipe-path recipe.json

FROM cacher-server AS build-server
# Copy workspace manifests, crates, and SQL migrations (embedded by unbak-server).
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY migrations ./migrations
RUN mkdir -p /out \
    && cargo build --release --locked --bin unbak-server \
    && cp /src/target/release/unbak-server /out/unbak-server \
    && strip /out/unbak-server

FROM cacher-worker AS build-worker
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY migrations ./migrations
RUN mkdir -p /out \
    && cargo build --release --locked --bin unbak-worker \
    && cp /src/target/release/unbak-worker /out/unbak-worker \
    && strip /out/unbak-worker

FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f AS unbak-server

LABEL org.opencontainers.image.source="https://github.com/gaurav46/unbak" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.title="unbak-server" \
      org.opencontainers.image.description="unbak control-plane HTTP API server"

COPY --from=build-server /out/unbak-server /usr/local/bin/unbak-server

USER 65532:65532
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/unbak-server"]

FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f AS unbak-worker

LABEL org.opencontainers.image.source="https://github.com/gaurav46/unbak" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.title="unbak-worker" \
      org.opencontainers.image.description="unbak stateless partition worker"

COPY --from=build-worker /out/unbak-worker /usr/local/bin/unbak-worker

USER 65532:65532

ENTRYPOINT ["/usr/local/bin/unbak-worker"]
