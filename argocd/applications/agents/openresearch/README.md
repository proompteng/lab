# OpenResearch

One container runs upstream [OpenResearch](https://github.com/alphaXiv/OpenResearch) with `orx up`. The `research-workspace` volume holds projects and the database.

Get the URL on a device connected to Tailscale.

```sh
ip=$(kubectl --context galactic-tailscale -n openresearch get service openresearch -o jsonpath='{.status.loadBalancer.ingress[?(@.ip)].ip}')
test -n "$ip" && printf 'http://%s:443/\n' "$ip"
```

Use the literal IPv4 address. OpenResearch rejects DNS hostnames and requires an HTTP origin. Tailscale encrypts the connection and forwards TCP 443 directly to port 4791. The existing owner-only `tag:private` grant covers port 443. Keep access restricted because the app includes a terminal without a login.
