// Shell pipeline that lists every NetworkManager connection of type "vlan"
// and dumps one tab-separated row per VLAN:
//   name  parent  id  autoconnect  ipv4-method  ipv4-addresses  ipv4-gateway  state  device
//
// `${line%:*}` / `${line##*:}` split NAME/TYPE off the compact `nmcli -t`
// listing from the right, which stays correct even if a connection name
// itself contains a colon (TYPE never does). Per-connection detail then
// comes from `nmcli -t -f ... connection show <name>` (not `-g`), which
// -- unlike `-g` -- prints a line for every requested key even when its
// value is empty, so positional parsing here can't drift.
var listScript = [
  'nmcli -t -f NAME,TYPE connection show | while IFS= read -r line; do',
  '  type="${line##*:}"',
  '  name="${line%:*}"',
  '  [ "$type" = "vlan" ] || continue',
  '  detail=$(nmcli -t -f connection.autoconnect,vlan.parent,vlan.id,ipv4.method,ipv4.addresses,ipv4.gateway,GENERAL.STATE,GENERAL.DEVICES connection show "$name")',
  '  auto=$(printf \'%s\\n\' "$detail" | sed -n \'s/^connection\\.autoconnect://p\')',
  '  parent=$(printf \'%s\\n\' "$detail" | sed -n \'s/^vlan\\.parent://p\')',
  '  vid=$(printf \'%s\\n\' "$detail" | sed -n \'s/^vlan\\.id://p\')',
  '  method=$(printf \'%s\\n\' "$detail" | sed -n \'s/^ipv4\\.method://p\')',
  '  addr=$(printf \'%s\\n\' "$detail" | sed -n \'s/^ipv4\\.addresses://p\')',
  '  gw=$(printf \'%s\\n\' "$detail" | sed -n \'s/^ipv4\\.gateway://p\')',
  '  state=$(printf \'%s\\n\' "$detail" | sed -n \'s/^GENERAL\\.STATE://p\')',
  '  device=$(printf \'%s\\n\' "$detail" | sed -n \'s/^GENERAL\\.DEVICES://p\')',
  '  printf \'%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n\' "$name" "$parent" "$vid" "$auto" "$method" "$addr" "$gw" "$state" "$device"',
  'done'
].join('\n')

function parseVlanRows(raw) {
  var lines = String(raw || "").split("\n")
  var rows = []

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i]
    if (!line) continue
    var f = line.split("\t")
    if (f.length < 9 || f[0] === "") continue

    rows.push({
      name: f[0],
      parent: f[1] || "",
      id: f[2] || "",
      autoconnect: f[3] === "yes",
      method: f[4] || "auto",
      address: f[5] || "",
      gateway: f[6] || "",
      state: f[7] || "",
      device: f[8] || ""
    })
  }

  return rows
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
