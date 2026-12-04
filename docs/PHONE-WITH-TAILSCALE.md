# Connect a phone with Tailscale

A phone needs an address of the server that starts with `https`, and it must reach that address. If your server has a Tailscale address, as [the install guide](INSTALL-DOCKER.md#2-get-an-https-address) sets it up, the phone needs the Tailscale app.

This works the same on Android, on an iPhone and on an iPad.

## Steps

1. Install the Tailscale app on the phone, and sign in to **the same account** as on the server.
2. Turn Tailscale on in the app.
3. Open the address of the server in the phone's browser. It is the address you wrote into `compose.yaml`, such as `https://my-server.my-net.ts.net`. If you see the sign-in page of ItSyncs, the phone reaches the server.
4. [Install the plugin](INSTALL-PLUGIN.md#with-brat) in Obsidian on the phone. BRAT is the easy way.
5. [Connect the phone](CONNECT-A-DEVICE.md#connect). Scan the QR code from the admin page with the phone's camera, and open the link in Obsidian.

## Good to know

- **Leave Tailscale turned on while you sync.** Without it the phone does not reach the server, and the plugin says "Offline" or "No server answers". Nothing is lost: it syncs when the server is reached again.
- **A phone syncs only while Obsidian is open on its screen.** There is no sync in the background. Phones do not allow it to a plugin. So open Obsidian and wait for "Synced" before you go offline, and after you wrote on another device. What you write while the phone is offline is kept, and it is sent the next time Obsidian is open with a connection.
- **A phone has no status bar.** The plugin's icon in Obsidian's menu opens its panel, and the panel shows the status.
- **A file larger than 50 MB is not downloaded to a phone.** The plugin lists it under **Not on this device**.

## Without Tailscale

Any address works that starts with `https`, that the phone reaches, and whose certificate the phone trusts: [HTTPS for the server](HTTPS.md). A certificate you made yourself is not trusted by a phone.

## It does not connect

| You see | Do this |
| --- | --- |
| The browser on the phone does not open the address | Is Tailscale on, on the phone and on the server? Are both signed in to the same account? |
| "No server answers" | The same. Then check that the server runs: [Health and logs](SERVER-HEALTH.md) |
| "A secure connection to the server could not be made" | The phone does not trust the certificate. Use Tailscale's address, or a real domain |
| "Offline" after it worked before | Turn Tailscale on. Then open the plugin's panel and choose **Sync now** |

More: [Troubleshooting](TROUBLESHOOTING.md).
