# VLANs

**Manage 802.1Q VLANs from the Omarchy bar.** The stock `omarchy.network`
widget covers Wi-Fi and DNS; this one fills the gap for VLANs: list, connect,
disconnect, create and delete them without opening a terminal.

| Your VLANs | New VLAN |
| :---: | :---: |
| <img src="docs/panel-list.png" width="360" alt="VLAN list with a switch and a delete button for each connection"> | <img src="docs/panel-new-vlan.png" width="360" alt="New VLAN form with parent interface, VLAN ID, name and IP configuration"> |

<sub>Screenshots use sample data. Colors follow your Omarchy theme.</sub>

## Install

```sh
omarchy plugin add https://github.com/Omar-sv88/omarchy-vlans.git --enable
```

### Coming from `io.github.omar-sv88.vlans`?

The plugin ID changed to `io.github.omar-sv88.vlan-manager`. Remove the old
one and install again; your VLAN connections live in NetworkManager and are
not touched.

```sh
omarchy plugin remove io.github.omar-sv88.vlans
omarchy plugin add https://github.com/Omar-sv88/omarchy-vlans.git --enable
```

## Features

- Every VLAN connection NetworkManager knows about, with parent interface,
  VLAN ID, IP mode and live status
- A switch per VLAN to connect or disconnect it
- Bar icon dimmed while no VLAN is active, pulsing while one is connecting or
  disconnecting
- **New VLAN** form: parent interface picker (auto-detected Ethernet and Wi-Fi
  devices), VLAN ID (1-4094), optional name, DHCP or manual IP and gateway,
  autoconnect toggle
- Delete with a confirmation dialog
- Follows `nmcli monitor`, so the bar on every screen stays in sync, including
  changes made outside the plugin
- Also refreshes every 15s while the panel is open, plus a manual Refresh
  button

The list shows up to 64 VLANs and gives NetworkManager 10 seconds to answer. If
any query fails, the last complete list stays on screen with an error. Connect,
disconnect, create and delete act on the profile's UUID, so two connections with
the same name are not confused, and give up after 45 seconds.

## Keyboard shortcut

The panel answers to shell IPC, so you can bind it to a key:

```sh
omarchy-shell io.github.omar-sv88.vlan-manager toggle
```

## Update and remove

```sh
omarchy plugin update io.github.omar-sv88.vlan-manager
omarchy plugin remove io.github.omar-sv88.vlan-manager
```

Add `--yes` to either command to skip the confirmation prompt.

## Requirements

- Omarchy with `omarchy-shell` (tested on Omarchy 4.6.3, Qt 6.12)
- NetworkManager (`nmcli`) with the `8021q` kernel module (present on any
  modern Linux install; loads automatically when a VLAN connection activates)
- A switch port that carries the tagged VLAN

## How it works

A Quickshell `bar-widget` loaded by `omarchy-shell`, using the same
`manifest.json` contract as Omarchy's first-party widgets.

| File | Role |
| --- | --- |
| `manifest.json` | Declares the plugin and its entry point |
| `Panel.qml` | Bar icon, popup panel and the `nmcli` calls behind every action |
| `Model.js` | Pure parsing and validation (VLAN ID range, CIDR, listing script, `nmcli` arguments), with no QML dependencies |

All VLAN operations run through `nmcli` as your user, with no sudo:
NetworkManager lets the active session manage its own connections.

## Development

```sh
node --test tests/*.js
omarchy plugin validate .
```

## License

MIT, see [LICENSE](LICENSE).
