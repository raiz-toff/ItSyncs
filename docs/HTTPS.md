# HTTPS for the server

Your devices and your browser reach the server at an address that starts with `https`. Obsidian on a phone talks to nothing else, and the admin page takes no password without it.

The server itself speaks plain HTTP on port 8080, to this computer alone. A second program on the same computer, the **HTTPS front**, takes the requests from your devices and hands them on. This page shows the fronts that people use most.

On this page:

- [Tailscale](#tailscale): the easy way at home
- [What every front must do](#what-every-front-must-do)
- [Caddy](#caddy)
- [nginx](#nginx)
- [Traefik](#traefik)
- [The reverse proxy of a NAS](#the-reverse-proxy-of-a-nas)
- [Cloudflare Tunnel](#cloudflare-tunnel)
- [A front in a container of its own](#a-front-in-a-container-of-its-own)
- [Change the address later](#change-the-address-later)
- [What was tried](#what-was-tried)

## Tailscale

[Tailscale](https://tailscale.com) is free for personal use. It opens no port to the internet: only your own devices reach the server. Each device needs the Tailscale app.

On the server's computer:

```sh
tailscale serve --bg 8080
```

It shows your address, such as `https://my-server.my-net.ts.net`. Write it into `ITSYNCS_PUBLIC_URL` in `compose.yaml`, and run `docker compose up -d`. [The install guide](INSTALL-DOCKER.md#2-get-an-https-address) has these steps in order, and [Connect a phone with Tailscale](PHONE-WITH-TAILSCALE.md) has the phone's side.

## What every front must do

Any front works if it does three things:

1. It sends the requests to `http://127.0.0.1:8080`.
2. It passes WebSocket connections on. The plugin uses one to learn at once that something changed.
3. It sets the header `X-Forwarded-Proto: https`. For a WebSocket connection, `wss` is taken too: Traefik writes that.

The front must run **on the same computer** as the server. `compose.yaml` offers port 8080 to this computer alone (`127.0.0.1`), and the server believes the header only from there.

In every case, write the HTTPS address into `ITSYNCS_PUBLIC_URL` and run `docker compose up -d`.

For a server that the whole internet can reach, use a long password and turn on the [authenticator app](SIGN-IN.md#authenticator-app). A private network such as Tailscale is safer than an open port.

## Caddy

[Caddy](https://caddyserver.com) does all three by itself and gets the certificate too. Its whole `Caddyfile`:

```text
notes.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

## nginx

Inside your `server` block for HTTPS:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    client_max_body_size 0;
    proxy_read_timeout 300s;
}
```

## Traefik

Traefik needs no extra part. It sets `X-Forwarded-Proto: https` for the pages by itself. For a WebSocket connection it writes `wss` in that header, and the server takes `wss` from a trusted front as `https` on such a connection. A middleware that sets the header, which an earlier form of this page asked for, is not needed any more. It does no harm if you have it.

**Untested with a full sync.** See [What was tried](#what-was-tried).

In a file of Traefik's file provider:

```yaml
http:
  routers:
    itsyncs:
      rule: "Host(`notes.example.com`)"
      entryPoints: [websecure]
      service: itsyncs
      tls: {}
  services:
    itsyncs:
      loadBalancer:
        servers:
          - url: "http://127.0.0.1:8080"
```

`websecure` is the name of your entry point for HTTPS. Add your certificate resolver under `tls`, as in your other routers.

## The reverse proxy of a NAS

Synology, QNAP and others have a reverse proxy in their settings. Make a rule from your HTTPS name to `http://localhost:8080`, and turn on WebSocket in the rule.

## Cloudflare Tunnel

Run `cloudflared` on the server's computer, and point the tunnel's public name to `http://127.0.0.1:8080`. No port is open. Cloudflare can read the traffic it carries, so it can read your notes on their way.

## A front in a container of its own

The examples above are for a front that runs on the computer itself. A front that runs in another Docker container reaches the server from another address, and the server does not believe its header. Then:

1. Put the front and the server into one Docker network, and let the front send its requests to `http://itsyncs:8080`.
2. Write the address or the range of the front in that network into `ITSYNCS_TRUSTED_PROXIES`, in place of `172.30.77.1`.

Name only the front there. Whoever is in that list can tell the server that a request is secure.

## Change the address later

1. Write the new address into `ITSYNCS_PUBLIC_URL` and run `docker compose up -d`.
2. Each device remembers the address it was connected with. So connect each device again, at the new address: [Connect again after the address changed](CONNECT-A-DEVICE.md#connect-again-after-the-address-changed). Nothing is deleted.
3. Passkeys belong to the address. Changing it ends every passkey: sign in with your password and add them again.

To keep the address when you move the server to a new computer: [The address of the server](BACKUP-AND-UPDATES.md#the-address-of-the-server).

## What was tried

| Front | Tried | Not tried |
| --- | --- | --- |
| Caddy 2, nginx (stable) | With the configuration on this page, on the server's computer, with a test certificate and `curl`: the admin page, the first setup, sign-in, and the WebSocket connection | A real certificate, a browser, a phone, a sync through it |
| Traefik 3 | The same, with a middleware that set `X-Forwarded-Proto: https`. Without it, Traefik was seen to send `wss` for the WebSocket connection, and the server of that time refused it. The server now takes `wss`, and its own tests send what Traefik sends | Traefik itself with the configuration on this page, which has no middleware. A real certificate, a browser, a phone, a sync through it |
| Tailscale Serve, the reverse proxy of a NAS, Cloudflare Tunnel, a front in a container of its own | **Untested** with the Docker setup of these guides | |

Something does not work? [Troubleshooting](TROUBLESHOOTING.md#the-browser-says-too-many-redirects).
