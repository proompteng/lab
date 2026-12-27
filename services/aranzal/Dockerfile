# syntax=docker/dockerfile:1
FROM rust:1.90-bookworm@sha256:3914072ca0c3b8aad871db9169a651ccfce30cf58303e5d6f2db16d1d8a7e58f AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src/ src/
ARG LAB_GIT_SHA
RUN printf '%s\n' "$LAB_GIT_SHA" | grep -Eq '^[0-9a-f]{40}$' \
    && cargo build --locked --release --bin aranzal \
    && strip target/release/aranzal

FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
COPY --from=builder --chmod=0555 /build/target/release/aranzal /usr/local/bin/aranzal
ARG LAB_GIT_SHA
ENV LAB_GIT_SHA=${LAB_GIT_SHA}
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/aranzal"]
CMD ["serve"]
