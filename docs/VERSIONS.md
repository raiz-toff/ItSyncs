# Versions

The plugin and the server have the same version number. This page is about version 0.1.0.

What changed in each version: [the changelog](../CHANGELOG.md).

## See which version you have

| What | Where |
| --- | --- |
| The plugin | In Obsidian: Settings, **Community plugins**, beside **ItSyncs**. Also Settings, **ItSyncs**, **Advanced**, **Details for support** |
| The server | On the admin page: **Settings**, **Version**. Or on the server's computer: `docker exec itsyncs itsyncs data-version`. Its last line names the version |
| The image Docker runs | `docker compose images` |

## The names of the server's image

Docker downloads the server from GitHub's registry.

| Name | What it is |
| --- | --- |
| `ghcr.io/raiz-toff/itsyncs:latest` | The newest version at the time of the download. `compose.yaml` uses it |
| `ghcr.io/raiz-toff/itsyncs:0.1.0` | Exactly this version. It never changes |

With `latest`, the server changes only when you run `docker compose pull`. To be sure which version runs, write a number: [One version, until you choose another](INSTALL-DOCKER.md#one-version-until-you-choose-another).

The image is for two kinds of processor: `amd64` (Intel and AMD) and `arm64` (64-bit ARM). Docker takes the right one by itself.

## Update

- The server: [Updating the server](BACKUP-AND-UPDATES.md#5-updating-the-server). Make a backup first.
- The plugin, on each device: [Update the plugin](INSTALL-PLUGIN.md#update-the-plugin).

When the plugin and the server do not work together, the plugin says "Update needed" and syncs nothing until one of them is updated. Your files and unsent changes are kept.

## The version of the data

The server's data has version numbers of its own. A newer server brings older data forward by itself, after a safety copy, and an older server refuses newer data: [Updating the server](BACKUP-AND-UPDATES.md#5-updating-the-server).

## If you used a test version before 0.1.0

The product had another name then. [The page about the new name](RENAME.md) says what to do once.
