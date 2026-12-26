# 🛸 flyvpn

Ephemeral Tailscale VPN with Fly.io.

Spin up a VPN in a few seconds across 17 regions.

## Why

`flyvpn` is for occasional VPN use if you want to stay away from free VPNs and do not trust mass-market providers.

Go use Mullvad past $5/€5 a month.

https://github.com/user-attachments/assets/cb4662af-c52e-4d40-be69-a59b5cde4119

## What it does

`bun run up`:

- lists the available Fly.io regions
- creates or reuses a Tailscale exit node
- selects the exit node on your Mac
- removes old `flyvpn-*` apps when you change regions

`bun run up --new` creates a new exit node and keeps existing `flyvpn-*` apps, even in the same region.

`bun run down` clears the local exit node and destroys one `flyvpn-*` app. When multiple apps exist, it asks which one to delete.

## Prerequisites

Install and configure these tools:

- [Bun](https://bun.sh/)
- [flyctl](https://fly.io/docs/flyctl/install/), signed in with permission to run `fly machine exec` on your apps
- [Tailscale](https://tailscale.com/download), connected to your tailnet

You also need a Tailscale auth key.

## Configure your tailnet

Add `tag:vpn` to your [tailnet policy file](https://tailscale.com/docs/reference/syntax/policy-file):

```json
{
  "tagOwners": {
    "tag:vpn": ["autogroup:admin"]
  },
  "autoApprovers": {
    "exitNode": ["tag:vpn"]
  }
}
```

Merge these entries with any existing `tagOwners` and `autoApprovers` entries.

Create a Tailscale auth key with these options:

- **Reusable**
- **Ephemeral**
- **Pre-approved**, if your tailnet requires device approval
- `tag:vpn`

See [Set up a server on your Tailscale network](https://tailscale.com/docs/how-to/set-up-servers) for auth key details.

## Start the VPN

Clone the repository:

```sh
git clone https://github.com/m7b-io/flyvpn.git
cd flyvpn
```

Set the auth key:

```sh
export TS_AUTHKEY=tskey-auth-...
```

Start the VPN:

```sh
bun run up
```

Select a region. `flyvpn` creates the exit node and selects it in Tailscale.

To create another exit node while keeping existing ones:

```sh
bun run up --new
```

This requires `TS_AUTHKEY` and selects the new exit node locally. Running `bun run up` without `--new` still removes the other apps.

`flyvpn` reads the Tailscale device ID from the app's running Fly Machine. It selects the local exit node with that ID by IP address.

If verification times out after 60 seconds, check that the app has one running Machine and approve the exit node in the Tailscale admin console if needed. Run `bun run up` again to reuse the region if you want to keep only one app. To keep multiple apps, select the device in Tailscale after verifying its IP on the intended Machine.

## Stop the VPN

```sh
bun run down
```

If multiple `flyvpn-*` apps exist, select the one to delete. If only one exists, the command deletes it directly. Do not use the `flyvpn-` prefix for other apps.

## License

`flyvpn` uses the [MIT License](LICENSE).
