# syntax=docker/dockerfile:1
FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS source
RUN apk add --no-cache curl patch
WORKDIR /temporal
RUN curl --fail --location --retry 3 https://codeload.github.com/temporalio/temporal/tar.gz/27a8c6b8ba594e23f2664f08d59dc4c5255c8c5b -o /tmp/source.tar.gz \
    && echo '07c16a4845e3317f5d651fe8afb2a372ce23ce403b1d3617312a330930a56d36  /tmp/source.tar.gz' | sha256sum -c - \
    && tar -xzf /tmp/source.tar.gz --strip-components=1 \
    && rm /tmp/source.tar.gz
COPY host-resources.patch /tmp/host-resources.patch
COPY host-resources.go common/sdk/host_resources.go
RUN patch --batch --fuzz=0 -p1 < /tmp/host-resources.patch
COPY routing-propagation.patch /tmp/routing-propagation.patch
COPY routing-reconciliation.go service/worker/workerdeployment/routing_reconciliation.go
RUN patch --batch --fuzz=0 -p1 < /tmp/routing-propagation.patch

FROM source AS test
COPY host-resources_test.go common/sdk/host_resources_test.go
COPY routing-*_test.go service/worker/workerdeployment/
COPY testdata/routing-reconciliation/ service/worker/workerdeployment/testdata/routing-reconciliation/
RUN mkdir /proof
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    set -eu; \
    patch --batch --fuzz=0 --reverse -p1 < /tmp/routing-propagation.patch; \
    if go test -mod=readonly -count=1 -run '^TestWorkerDeploymentSuite$/Test_RoutingSignalAtActivityCompletion$' ./service/worker/workerdeployment > /proof/routing-baseline.log 2>&1; then \
      cat /proof/routing-baseline.log; exit 1; \
    fi; \
    grep -F 'Should be empty, but was map[previous:revision_numbers:98]' /proof/routing-baseline.log; \
    patch --batch --fuzz=0 -p1 < /tmp/routing-propagation.patch; \
    go test -mod=readonly -count=1 ./service/worker/workerdeployment ./service/worker/workerdeployment/replaytester > /proof/routing.log 2>&1 \
      || { cat /proof/routing.log; exit 1; }
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    set -eu; \
    sed '/^--- a\/go.mod/,$d' /tmp/host-resources.patch > /tmp/factory.patch; \
    patch --batch --fuzz=0 --reverse -p1 < /tmp/factory.patch; \
    if go test -mod=readonly -v -count=1 -run TestHostResourcesReachSDKHeartbeat ./common/sdk > /proof/baseline.log 2>&1; then \
      cat /proof/baseline.log; exit 1; \
    fi; \
    grep -F 'missing or invalid memory in real SDK heartbeat: 0.000000' /proof/baseline.log; \
    patch --batch --fuzz=0 -p1 < /tmp/factory.patch; \
    go test -mod=readonly -v -count=1 -run TestHostResources ./common/sdk > /proof/host-resources.log 2>&1 \
      || { cat /proof/host-resources.log; exit 1; }

FROM test AS builder
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -mod=readonly -trimpath -o /tmp/temporal-server ./cmd/server

FROM scratch AS evidence
COPY --from=test /proof/ /

FROM mirror.gcr.io/temporalio/server:1.33.0@sha256:186e82429c2c22489a82cd1ef38f22b101d3b9e06a4e1d88b662061587182518 AS runtime
COPY --from=builder /tmp/temporal-server /usr/local/bin/temporal-server
LABEL org.opencontainers.image.base.name="mirror.gcr.io/temporalio/server:1.33.0" \
      ai.proompteng.temporal.upstream-revision="27a8c6b8ba594e23f2664f08d59dc4c5255c8c5b" \
      ai.proompteng.temporal.patch="host-resources-v1,routing-propagation-v1"
