# queue-rust — ядро очереди задач на Rust (docs/specs/queue-rust.md).
# Образ собирает CI tAIBE (ghcr.io/agolubenk/hr-helper-v2-queue-rust), прод HR тянет дайджест:
# сервис queue-rust в infra/docker/docker-compose.contabo.yml (HR), ранбук — docs/ops/queue-rust-prod.md.
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked \
 && strip target/release/queue-rust

FROM debian:bookworm-slim
RUN useradd --system --uid 10001 --create-home --shell /usr/sbin/nologin queue \
 && mkdir -p /app/data && chown queue:queue /app/data
COPY --from=build /src/target/release/queue-rust /usr/local/bin/queue-rust
WORKDIR /app
USER queue
ENV OQ_STORE=sqlite \
    OQ_DB_PATH=/app/data/ops.db \
    QUEUE_RUST_PORT=8798
EXPOSE 8798
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/usr/local/bin/queue-rust", "--healthcheck"]
ENTRYPOINT ["/usr/local/bin/queue-rust"]

ARG TAIBE_SHA=
ENV TAIBE_SHA=$TAIBE_SHA
LABEL org.tAIBE.sha=$TAIBE_SHA
