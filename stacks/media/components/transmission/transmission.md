# Transmission

|               |                                                         |
| ------------- | ------------------------------------------------------- |
| Homepage      | https://transmissionbt.com/                             |
| Releases      | https://github.com/transmission/transmission/releases   |
| Documentation | https://transmission.readthedocs.io/                    |
| Docker Image  | https://docs.linuxserver.io/images/docker-transmission/ |

BitTorrent client. Downloads media files acquired by Radarr and Sonarr.

Transmission mounts the shared media storage configured in the [Media stack README](../../README.md) at `/media`.

```sh
# Configure Media profile
pulumi config set transmission:media jellyfin-media

# Enable Transmission
pulumi config set transmission:enabled true
# Required when using media:hostPath
pulumi config set transmission:requiredNodeLabel kubernetes.io/hostname=<host>

# (Recommended) Use specified Longhorn volume for config
pulumi config set transmission:fromVolume transmission

pulumi up
```

## Arr Stack Integration

```sh
# Show cluster endpoint
pulumi stack output --show-secrets --json | jq -r '.endpoints.cluster.transmission'

# Show browser URL
pulumi stack output --show-secrets --json | jq -r '.endpoints.private.transmission'
```

Add Transmission as a download client at **Settings → Download Clients → Add → Transmission**:

- Host: `transmission.transmission`
- Port: `9091`
- Url Base: `/transmission/`
- Click **Test**, then **Save**

Then add a **Remote Path Mapping** at **Settings → Download Clients → Remote Path Mappings**:

- Host: `transmission.transmission`
- Remote Path: `/downloads/complete`
- Local Path: `/media/downloads/complete`

Downloads are saved to `/downloads/complete` inside the container, which maps to the host's media downloads folder.

In case of _Radarr_ map `/downloads/complete/radarr` to `/media/downloads/complete/radarr/`

## Seeding

Transmission seeds a finished torrent forever unless a seed goal is set, and Sonarr/Radarr only remove a completed download after the client stops it — so without a limit, imported files stay in `downloads/complete` indefinitely.

The stack sets a global seed ratio:

```sh
pulumi config set transmission:seedRatio 2
```

The value is written to `ratio-limit` / `ratio-limit-enabled` in `/config/settings.json` at every pod start, so it applies to every torrent and every app using this client. Changing it in the Transmission UI is reverted on the next restart — change the config key instead. Raise it for private trackers that require a higher ratio.

Completed torrents are then removed by Sonarr/Radarr (`Remove Completed`), which deletes the download copy; files already imported into the library stay because imports are hardlinks on the same volume.
