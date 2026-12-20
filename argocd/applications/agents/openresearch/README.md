# OpenResearch

Open [OpenResearch](https://openresearch.ide-newton.ts.net/) from the owner's Tailscale account.

One container runs the upstream [OpenResearch CLI](https://github.com/alphaXiv/OpenResearch) with `orx up`. Projects and the database live on the `research-workspace` volume.

The terminal has no login of its own. The Tailscale Ingress uses the existing owner-only `tag:private` grant and terminates HTTPS. Only its pod can reach the internal `webresearch` listener on the cluster's Traefik. The route checks the owner, hostname and browser origin before translating Host and Origin to the HTTP address accepted by OpenResearch. Keep the listener off the public load balancer.
