# Factorio Space Age

One Pelican server runs the official Linux x64 Factorio headless server with the
**Space Age** expansion (`base`, `elevated-rails`, `quality`, `space-age`) inside
the existing Wings VM. The server uses 4 GiB RAM, up to four CPUs, 8 GiB storage,
no swap, and UDP allocation `34197`. Gameplay stays private to the home LAN (`100.100.244.185:34197`) and tailnet
(`pelican-games.ide-newton.ts.net:34197`; `visibility.public = false`,
`visibility.lan = true`, `auto_pause = true`, generated 32-character `game_password`).

## Provision

After the reviewed commit passes CI, ensure the Wings VM has been restarted once to
pick up the expanded `12 GiB` RAM / `8 vCPU` sizing and UDP `34197` port forward,
then copy this directory into the Panel pod's `/tmp/factorio` and run
`php /tmp/factorio/provision.php` from `/var/www/html`. Remove `/tmp/factorio` afterward.

The helper imports its Egg and creates `external_id=galactic-factorio` through
Pelican's native services. A repeated invocation returns the existing server and cleans
up any legacy blind daily restart schedule without reinstalling, changing passwords, or
overwriting saves.

Runtime and installer images are digest-pinned. `install.sh` downloads the official
Factorio Linux x64 headless archive directly from `factorio.com` (which bundles the
Space Age expansion modules), writes `mods/mod-list.json` enabling the bundled DLC
modules, and creates `saves/gamesave.zip` only if absent. `AUTO_UPDATE` defaults to `1`
so restarts check `https://factorio.com/api/latest-releases` and apply new Factorio
headless releases automatically without touching saves, mods, or `server-settings.json`.
The Panel's `game-auto-updater` sidecar polls `https://factorio.com/api/latest-releases`
every 10 minutes and triggers a graceful Pelican restart only when a newer release exists
for `FACTORIO_VERSION` and zero players are connected.

## Connect

Open Factorio (with the **Space Age** DLC enabled), choose
**Multiplayer → Connect to address**, and enter the direct LAN MetalLB address when at
home (`<1 ms` UDP, avoiding Tailscale DERP relaying):

```text
100.100.244.185:34197
```

When playing remotely over Tailscale, use `<pelican-games tailnet IPv4>:34197`.

Retrieve the generated `game_password` privately from `data/server-settings.json` in
Pelican's file manager (`https://pelican.ide-newton.ts.net`).

## Validate

```sh
bash -n argocd/applications/pelican/factorio/{install,start}.sh
python3 -m unittest discover -s argocd/applications/pelican/factorio -p 'test_*.py'
php -l argocd/applications/pelican/factorio/provision.php
```
