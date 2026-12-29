// Shell pipeline that lists every NetworkManager connection of type "vlan"
// and dumps one tab-separated row per VLAN:
//   uuid  name  parent  id  autoconnect  ipv4-method  ipv4-addresses  ipv4-gateway  state  device
//
// Profiles are queried and acted on by UUID, since names need not be unique.
// Values are read unescaped (`-e no`), one `key:value` line each, and only the
// first line of a key counts. Tabs are dropped, so a value cannot add columns.
//
// The panel buffers all of this in the shell's memory, so it is bounded: at
// most `maxVlans` rows, a few KiB per connection, a cap on the total, and one
// deadline for the whole listing. Any query that fails, or says more than its
// cap, fails the listing; "#end" marks one that ran to completion.
var maxVlans = 64
var maxListBytes = 65536
var listSeconds = 10

// Passes on at most $1 bytes and fails if there were more. `head` alone would
// cut the output and leave success to whether the writer had already finished.
var capped = 'capped() { head -c "$1" && [ "$(head -c 1 | wc -c)" -eq 0 ]; }'

var listScript = [
  capped,
  'field() { printf \'%s\\n\' "$detail" | sed -n "/^$1:/{s/^[^:]*://;p;q;}" | tr -d \'\\t\'; }',
  'list() {',
  'local all detail line uuid n=0',
  'all=$(nmcli -e no -t -f UUID,TYPE connection show | capped 262144) || return 1',
  'while IFS= read -r line; do',
  '  [ "${line#*:}" = "vlan" ] || continue',
  '  uuid="${line%%:*}"',
  '  if [ "$n" -ge ' + maxVlans + ' ]; then echo "#truncated"; break; fi',
  '  n=$((n + 1))',
  '  detail=$(nmcli -e no -t -f connection.id,connection.autoconnect,vlan.parent,vlan.id,ipv4.method,ipv4.addresses,ipv4.gateway,GENERAL.STATE,GENERAL.DEVICES connection show uuid "$uuid" | capped 4096) || return 1',
  '  printf \'%s\' "$uuid"',
  '  for key in connection.id vlan.parent vlan.id connection.autoconnect ipv4.method ipv4.addresses ipv4.gateway GENERAL.STATE GENERAL.DEVICES; do',
  '    printf \'\\t%s\' "$(field "$key")"',
  '  done',
  '  echo',
  'done <<< "$all"',
  'echo "#end"',
  '}',
  'set -o pipefail',
  'list | capped ' + maxListBytes
].join('\n')

// `timeout` signals the whole process group, so a stuck nmcli dies with it.
function listCommand(seconds) {
  return ["timeout", "-k", "2", String(seconds || listSeconds), "bash", "-c", listScript]
}

// Connect, disconnect, create and delete: nmcli gives up after `actionSeconds`
// and is killed shortly after, and only the start of its error text is kept.
// The arguments reach nmcli as they are, never through the shell's parser.
var actionSeconds = 45

function actionCommand(args, seconds) {
  var limit = seconds || actionSeconds
  return ["timeout", "-k", "2", String(limit + 5), "bash", "-c",
    'set -o pipefail; "$@" 2>&1 >/dev/null | head -c 4096 >&2',
    "bash", "nmcli", "--wait", String(limit)].concat(args)
}

function actionError(stderr, exitCode, fallback) {
  if (exitCode === 0) return ""
  if (exitCode === 124 || exitCode === 137) return "NetworkManager did not answer in time"
  return friendlyError(stderr) || fallback
}

// `nmcli monitor` only says that something changed. Each line reaches the panel
// as an empty one, read in small pieces, so nothing long is ever buffered.
function monitorCommand() {
  return ["bash", "-c", "exec nmcli monitor > >(while IFS= read -r -n 256 _; do echo; done)"]
}

function interfacesCommand() {
  return ["timeout", "-k", "2", "10", "bash", "-c",
    capped + "; set -o pipefail; nmcli -t -f DEVICE,TYPE device status | capped 16384"]
}

// A failed or cut-off listing returns an error and no rows, so the panel can
// keep the list it already had.
function listResult(raw, exitCode) {
  var lines = String(raw || "").split("\n")
  var error = ""
  if (exitCode === 124 || exitCode === 137) error = "NetworkManager did not answer in time"
  else if (exitCode !== 0 || lines.indexOf("#end") === -1) error = "Could not read VLANs from NetworkManager"
  return {
    error: error,
    rows: error ? [] : sortVlans(parseVlanRows(raw)),
    truncated: !error && lines.indexOf("#truncated") !== -1
  }
}

function parseVlanRows(raw) {
  var lines = String(raw || "").split("\n")
  var rows = []

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i]
    if (!line) continue
    var f = line.split("\t")
    if (f.length < 10 || !isUuid(f[0])) continue

    rows.push({
      uuid: f[0],
      name: f[1],
      parent: f[2],
      id: f[3],
      autoconnect: f[4] === "yes",
      method: f[5] || "auto",
      address: f[6],
      gateway: f[7],
      state: f[8],
      device: f[9]
    })
  }

  return rows
}

function isUuid(value) {
  return /^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/.test(String(value || ""))
}

function sortVlans(rows) {
  var list = Array.isArray(rows) ? rows.slice() : []
  list.sort(function(a, b) {
    var aActive = a.state === "activated"
    var bActive = b.state === "activated"
    if (aActive !== bActive) return aActive ? -1 : 1
    return (parseInt(a.id, 10) || 0) - (parseInt(b.id, 10) || 0)
  })
  return list
}

function vlanIsActive(vlan) {
  return !!vlan && vlan.state === "activated"
}

function vlanIsPending(vlan) {
  return !!vlan && (vlan.state === "activating" || vlan.state === "deactivating")
}

function vlanSubtitle(vlan) {
  if (!vlan) return ""
  var parts = []
  if (vlan.parent) parts.push(vlan.parent)
  parts.push("VLAN " + (vlan.id || "?"))
  parts.push(vlanIpLabel(vlan))
  return parts.join(" · ")
}

function vlanIpLabel(vlan) {
  if (!vlan) return ""
  if (vlan.method === "manual") return vlan.address || "Manual"
  return "DHCP"
}

function vlanStatusLabel(vlan) {
  if (!vlan) return ""
  if (vlanIsPending(vlan)) return vlan.state === "activating" ? "Connecting…" : "Disconnecting…"
  return vlanIsActive(vlan) ? "Active" : "Off"
}

// Only ethernet/wifi devices make sense as a VLAN parent -- loopback, the
// VLAN sub-interfaces themselves, and virtual devices (bridges, tun/tap)
// are filtered out.
function parseParentInterfaces(raw) {
  var lines = String(raw || "").split("\n")
  var seen = {}
  var out = []

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i]
    if (!line) continue
    var idx = line.lastIndexOf(":")
    if (idx === -1) continue
    var device = line.substring(0, idx)
    var type = line.substring(idx + 1)
    if (device === "" || seen[device]) continue
    if (type !== "ethernet" && type !== "wifi") continue
    seen[device] = true
    out.push(device)
    if (out.length >= maxVlans) break
  }

  return out
}

function isValidVlanId(value) {
  var s = String(value || "").trim()
  if (!/^\d+$/.test(s)) return false
  var n = parseInt(s, 10)
  return n >= 1 && n <= 4094
}

function isValidCidr(value) {
  var s = String(value || "").trim()
  var m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/)
  if (!m) return false
  for (var i = 1; i <= 4; i++) {
    if (parseInt(m[i], 10) > 255) return false
  }
  var prefix = parseInt(m[5], 10)
  return prefix >= 0 && prefix <= 32
}

function isValidIpv4(value) {
  var s = String(value || "").trim()
  var m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  for (var i = 1; i <= 4; i++) {
    if (parseInt(m[i], 10) > 255) return false
  }
  return true
}

function ifnameForId(id) {
  return "vlan" + id
}

// argv for `nmcli`, deliberately built as an array (never a shell string):
// Quickshell's Process runs this directly via execve, so con-name/address/
// gateway text reaches nmcli as literal argv entries -- no shell is ever
// involved and no value here can be interpreted as a command.
function buildAddArgs(fields) {
  var args = [
    "connection", "add", "type", "vlan",
    "con-name", fields.name,
    "ifname", fields.ifname,
    "dev", fields.parent,
    "id", String(fields.id),
    "connection.autoconnect", fields.autoconnect ? "yes" : "no"
  ]

  if (fields.ipMode === "manual") {
    args.push("ipv4.method", "manual")
    args.push("ipv4.addresses", fields.address)
    if (fields.gateway) args.push("ipv4.gateway", fields.gateway)
  } else {
    args.push("ipv4.method", "auto")
  }

  return args
}

// NetworkManager connection names/addresses and nmcli error text are local
// user-controlled data that reach default (AutoText) QML Text sinks --
// escape markup-triggering characters so a crafted connection name can't be
// interpreted as rich text by components (like the shared ConfirmDialog)
// that don't expose a textFormat override.
function escapeText(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function friendlyError(stderr) {
  var text = String(stderr || "").trim()
  if (text === "") return ""
  var lines = text.split("\n")
  return lines[lines.length - 1].replace(/^Error:\s*/, "")
}

if (typeof module !== "undefined") {
  module.exports = {
    listScript: listScript,
    listCommand: listCommand,
    listResult: listResult,
    actionCommand: actionCommand,
    actionError: actionError,
    monitorCommand: monitorCommand,
    interfacesCommand: interfacesCommand,
    maxVlans: maxVlans,
    parseVlanRows: parseVlanRows,
    sortVlans: sortVlans,
    vlanIsActive: vlanIsActive,
    vlanIsPending: vlanIsPending,
    vlanSubtitle: vlanSubtitle,
    vlanIpLabel: vlanIpLabel,
    vlanStatusLabel: vlanStatusLabel,
    parseParentInterfaces: parseParentInterfaces,
    escapeText: escapeText,
    isValidVlanId: isValidVlanId,
    isValidCidr: isValidCidr,
    isValidIpv4: isValidIpv4,
    ifnameForId: ifnameForId,
    buildAddArgs: buildAddArgs,
    friendlyError: friendlyError
  }
}
