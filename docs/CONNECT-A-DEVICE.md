# Connect a device

A device is a computer, a phone or a tablet with Obsidian. To sync, it must be connected to your server once. You need:

- a running server, with its setup finished: [Install ItSyncs with Docker](INSTALL-DOCKER.md);
- the plugin in Obsidian on the device, turned on: [Install the plugin](INSTALL-PLUGIN.md).

A phone must also reach the server: [Connect a phone with Tailscale](PHONE-WITH-TAILSCALE.md).

## Connect

Each device needs a code of its own. A code works once, and for 10 minutes.

1. On the admin page, open **Devices**, choose **Add a device**, then **Show code**. You see a QR code and a short code.
2. In Obsidian on the device, go to Settings, **ItSyncs**, and choose **Connect to a server**.
3. Type the address of the server and the short code. Press **Continue**.
   On a phone it is easier to scan the QR code with the camera and to open the link in Obsidian: the address and the code are then filled in. With only the phone at hand, open the admin page in the phone's browser, and type the address and the short code into the plugin.
4. The plugin asks **Is this your server?** Check the address, and press **Connect this device**.
5. The plugin compares the vault with the server, and shows what the first sync will do. Read the numbers. Then press **Start first sync**. [Your first sync](FIRST-SYNC.md) explains this screen.

You see "Synced" when it is done.

**Start with one device.** Connect the device that has your notes, and wait for "Synced". Then connect the next one.

## The code does not work

| The plugin says | Do this |
| --- | --- |
| This code has expired | A code works for 10 minutes. Make a new code on the admin page |
| That code does not match, or it has expired | Check it and type it again, or make a new code |
| This code was already used | A code works once. Make a new code |
| There were too many tries | The code no longer works. Make a new code |
| The server is not set up yet | Finish [step 5 of the install guide](INSTALL-DOCKER.md#5-finish-the-setup-in-a-browser), and try again |
| No server answers at this address | Check the address, and that the server runs. On a phone: is Tailscale on? |
| This address starts with "http" | Use the address that starts with `https` |

More messages, each with what to do: [Troubleshooting](TROUBLESHOOTING.md) and [Every message of the plugin](PROBLEM-CODES.md#connecting).

## A code without the admin page

The server's computer makes a code too:

```sh
docker exec itsyncs itsyncs pair --vault notes --device "my phone"
```

It prints a code, a short code and a link. Open the link on the device, or type the address and the short code there.

## Connect again after the address changed

A device remembers the address it was connected with. If the server gets a new address, the device can no longer reach the server, and it cannot find the new address by itself. On each device:

1. Go to Settings, **ItSyncs**, **Advanced**, and choose **Disconnect**. Your files stay on the device.
2. Connect it as in [Connect](#connect), with the new address and a new code.

Nothing is deleted. The device compares every file with the server. Where both have a different version of a note, you get both.

The device is now in the server's list twice: once from before, once new. On the admin page, open **Devices** and remove the old entry.

## When the plugin says "Connect again"

The server no longer accepts this device. It may have been removed on the admin page, or the server was restored from a backup. Choose **Connect again** in the plugin, and use a new code. Your files and your unsent changes are kept. Every file is then compared with the server, and nothing is deleted.
