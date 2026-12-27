# Kubernetes API load balancer on the NUC

HAProxy forwards TCP port 6443 to Ryzen, Altra and Turin on the provider LAN.
Keep the listener private. This optional path is independent of the
[direct Galactic contexts](../../../docs/runbooks/galactic-kubernetes-access.md).
The NUC runs Docker Compose with a local copy of this directory.

## Check a backend change

Confirm the server addresses in [haproxy.cfg](haproxy.cfg) against the current
control planes. The hostnames on two nodes still contain old addresses.

```bash
kubectl --context galactic-lan -n default get endpointslices \
  -l kubernetes.io/service-name=kubernetes -o wide
ssh nuc 'docker exec -i k8s-api-lb-haproxy haproxy -c -V -f /dev/stdin' \
  < devices/nuc/k8s-api-lb/haproxy.cfg
```

Check connectivity from the proxy container. Its Docker network can reach
the LAN even when Tailscale filters replies to the NUC host on the overlapping
address range.

```bash
awk '$1 == "server" {print $3}' devices/nuc/k8s-api-lb/haproxy.cfg |
while read -r address; do
  ssh -n nuc "docker exec k8s-api-lb-haproxy timeout 5 openssl s_client \
    -connect $address -servername kubernetes.default.svc </dev/null 2>/dev/null |
    openssl x509 -noout -fingerprint -sha256 -checkhost kubernetes.default.svc"
done
```

## Deploy

For a first install, create the directory, copy both files and run Compose.

```bash
ssh nuc 'mkdir -p ~/k8s-api-lb'
scp devices/nuc/k8s-api-lb/{docker-compose.yaml,haproxy.cfg} nuc:k8s-api-lb/
ssh nuc 'cd ~/k8s-api-lb && docker compose up -d && docker compose ps'
```

For a backend update, validate first, preserve the previous file and reload
the HAProxy master. Write through the existing bind mount so the container
sees the change. Compose alone does not reload a changed config file.

```bash
ssh nuc 'cd ~/k8s-api-lb && cp -p haproxy.cfg haproxy.cfg.bak.$(date +%s) &&
  cat > haproxy.cfg &&
  docker exec k8s-api-lb-haproxy haproxy -c -f /usr/local/etc/haproxy/haproxy.cfg &&
  docker compose kill -s USR2 haproxy' < devices/nuc/k8s-api-lb/haproxy.cfg
```

## Verify

Use the Kubernetes service name shared by all three API certificates.
The NUC IP is not a shared certificate identity. Keep CA verification enabled.
These flags leave the current kubeconfig unchanged.

```bash
for attempt in 1 2 3; do
  kubectl --context galactic-lan -n kube-system --request-timeout=5s \
    --server=https://100.100.244.148:6443 --tls-server-name=kubernetes.default.svc \
    get --raw=/readyz || exit 1
  echo
done
ssh nuc 'docker logs --since 1m k8s-api-lb-haproxy 2>&1 | grep k8s_controlplanes/'
```

Confirm all three servers handled a request. If the checks fail, restore the
saved file through the same mount, reload and repeat the checks.
