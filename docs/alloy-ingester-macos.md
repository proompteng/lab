# Grafana Alloy on macOS

This guide covers installing and running Grafana Alloy locally on macOS so you can ship OTLP logs (and optionally traces/metrics) to the lab's observability stack over Tailscale.

## Version alignment

Match the local binary to the cluster version. Current enabled deployments use `grafana/alloy:v1.18.1` (see
`argocd/applications/*/alloy-deployment.yaml`). If Homebrew is on a different version, install the pinned release archive
instead or upgrade the cluster manifests in sync.

## Install

### Option A: Homebrew (preferred when available)

Install the Homebrew formula and confirm the binary:

```bash
brew install grafana-alloy
/opt/homebrew/opt/grafana-alloy/bin/alloy --version
```

Homebrew stores configuration in `/opt/homebrew/etc/grafana-alloy` and data in
`/opt/homebrew/var/lib/grafana-alloy/data`. The service runs `alloy run /opt/homebrew/etc/grafana-alloy`,
so only `*.alloy` files in that directory are loaded.

### Option B: Download the macOS release archive

Download the Grafana Alloy v1.18.1 macOS ZIP archive for your architecture from the official release page, then unpack
and place the `alloy` binary on your PATH:

```bash
alloy_arch="$(uname -m)"
case "$alloy_arch" in
  arm64) alloy_arch="arm64" ;;
  x86_64) alloy_arch="amd64" ;;
  *) echo "unsupported architecture: $alloy_arch" >&2; exit 1 ;;
esac
alloy_archive="alloy-darwin-${alloy_arch}.zip"
unzip "$alloy_archive"
sudo install -m 0755 "${alloy_archive%.zip}" /usr/local/bin/alloy
alloy --version
```

## Configure

Homebrew runs Alloy from `/opt/homebrew/etc/grafana-alloy/config.alloy` (this is the file `brew services` uses). The
pipeline below forwards local OTLP logs to Loki, bounded traces to Tempo, and cumulative metrics to Mimir over
Tailscale while dropping two known failure modes:

- `codex-app-server` reuses one OpenTelemetry trace ID across an entire desktop session, growing past Tempo's 5 MB
  `max_bytes_per_trace` limit (`TRACE_TOO_LARGE`) and flooding single-span `auth` / `realtime_conversation` traces.
- `codex-app-server` emits delta-temporality histograms and sums (`codex.sqlite.logs.write.v2.*`,
  `codex.tool.call.v2.*`, etc.) that Mimir's cumulative OTLP endpoint rejects with HTTP 400.

1. Ensure the config directory exists:

```bash
mkdir -p /opt/homebrew/etc/grafana-alloy
```

2. Save the config below to `/opt/homebrew/etc/grafana-alloy/config.alloy`:

```alloy
logging {
  level = "info"
}

otelcol.receiver.otlp "local" {
  http {
    endpoint = "127.0.0.1:4318"
  }

  output {
    logs    = [otelcol.processor.memory_limiter.local.input]
    traces  = [otelcol.processor.memory_limiter.local.input]
    metrics = [otelcol.processor.memory_limiter.local.input]
  }
}

otelcol.processor.memory_limiter "local" {
  check_interval = "1s"
  limit          = "256MiB"
  spike_limit    = "64MiB"

  output {
    logs    = [otelcol.processor.batch.logs.input]
    traces  = [otelcol.processor.filter.traces.input]
    metrics = [otelcol.processor.filter.metrics.input]
  }
}

otelcol.processor.filter "traces" {
  error_mode = "ignore"

  traces {
    span = [
      // Drop multi-hour single-trace desktop sessions that exceed Tempo's 5 MB max_bytes_per_trace cap.
      `resource.attributes["service.name"] == "codex-app-server"`,
    ]
  }

  output {
    traces = [otelcol.processor.transform.traces.input]
  }
}

otelcol.processor.transform "traces" {
  error_mode = "ignore"

  trace_statements {
    context = "span"
    statements = [
      `truncate_all(attributes, 1024)`,
    ]
  }

  output {
    traces = [otelcol.processor.batch.traces.input]
  }
}

otelcol.processor.filter "metrics" {
  error_mode = "ignore"

  metrics {
    metric = [
      // Mimir OTLP ingestion requires cumulative temporality; drop delta sums and histograms before export.
      `type == METRIC_DATA_TYPE_SUM and aggregation_temporality == AGGREGATION_TEMPORALITY_DELTA`,
      `type == METRIC_DATA_TYPE_HISTOGRAM and aggregation_temporality == AGGREGATION_TEMPORALITY_DELTA`,
      `type == METRIC_DATA_TYPE_EXPONENTIAL_HISTOGRAM and aggregation_temporality == AGGREGATION_TEMPORALITY_DELTA`,
    ]
  }

  output {
    metrics = [otelcol.processor.batch.metrics.input]
  }
}

otelcol.processor.batch "logs" {
  output {
    logs = [otelcol.exporter.loki.observability.input]
  }
}

otelcol.processor.batch "traces" {
  output {
    traces = [otelcol.exporter.otlphttp.tempo.input]
  }
}

otelcol.processor.batch "metrics" {
  output {
    metrics = [otelcol.exporter.otlphttp.mimir.input]
  }
}

otelcol.exporter.loki "observability" {
  forward_to = [loki.write.observability.receiver]
}

loki.write "observability" {
  endpoint {
    url = "https://loki.ide-newton.ts.net/loki/api/v1/push"
  }
}

otelcol.exporter.otlphttp "tempo" {
  client {
    endpoint = "https://tempo.ide-newton.ts.net"
  }
}

otelcol.exporter.otlphttp "mimir" {
  client {
    endpoint = "https://mimir.ide-newton.ts.net/otlp"
  }
}
```

Notes:

- The OTLP HTTP receiver listens on `127.0.0.1:4318` for local apps (for example, Codex).
- Loki, Tempo, and Mimir are exposed over Tailscale HTTPS ingress at `https://loki.ide-newton.ts.net`,
  `https://tempo.ide-newton.ts.net`, and `https://mimir.ide-newton.ts.net`.
- Loki OTLP ingestion is not enabled in this stack, so we send logs through the Loki push API at
  `https://loki.ide-newton.ts.net/loki/api/v1/push`. Tempo expects OTLP traces at `/v1/traces`, and Mimir expects
  cumulative OTLP metrics at `/otlp/v1/metrics`.

### Codex OTEL config (this host)

Codex is configured to emit OTLP logs locally so Alloy can forward them to Loki while keeping trace and delta-metric
exporters disabled. The config lives at `~/.codex/config.toml`:

```toml
[otel]
log_user_prompt = true
exporter = { otlp-http = { endpoint = "http://127.0.0.1:4318/v1/logs", protocol = "binary" } }
trace_exporter = "none"
metrics_exporter = "none"
```

Keep the endpoint on `127.0.0.1:4318` to match the Alloy `otelcol.receiver.otlp` block.

To label logs under `service="codex"` in Loki, set the originator override when launching Codex:

```bash
export CODEX_INTERNAL_ORIGINATOR_OVERRIDE=codex
```

## Run

Start Alloy in the foreground:

```bash
/opt/homebrew/opt/grafana-alloy/bin/alloy run \
  --storage.path=/opt/homebrew/var/lib/grafana-alloy/data \
  /opt/homebrew/etc/grafana-alloy/config.alloy
```

Or start it as a background service:

```bash
brew services start grafana-alloy
```

## Pointing to the cluster over Tailscale

Make sure your machine is on Tailscale. The Tailscale HTTPS ingresses publish the endpoints:

- Loki logs: `https://loki.ide-newton.ts.net/loki/api/v1/push`
- Tempo traces: `https://tempo.ide-newton.ts.net` (OTLP HTTP `/v1/traces`)
- Mimir metrics: `https://mimir.ide-newton.ts.net/otlp` (OTLP HTTP `/otlp/v1/metrics`)

## Verify

- Alloy logs should show successful sends to `https://loki.ide-newton.ts.net/loki/api/v1/push` once logs flow.
- Smoke-test Loki: `curl -s https://loki.ide-newton.ts.net/loki/api/v1/status/buildinfo`.
- Smoke-test Tempo: `curl -s https://tempo.ide-newton.ts.net/api/status/buildinfo`.
- Smoke-test Mimir: `curl -s https://mimir.ide-newton.ts.net/prometheus/api/v1/status/buildinfo`.

## Troubleshooting

- **No logs arriving:** confirm your local app is exporting OTLP HTTP to `127.0.0.1:4318` and Alloy is running.
- **Connection errors:** verify Tailscale is up and the `loki.ide-newton.ts.net`, `tempo.ide-newton.ts.net`, and
  `mimir.ide-newton.ts.net` hostnames resolve.

## Uninstall

- Homebrew: `brew uninstall grafana-alloy`
- Manual install: remove `/usr/local/bin/alloy` and delete `~/.config/alloy` if no longer needed.
