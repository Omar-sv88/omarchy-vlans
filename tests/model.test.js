const test = require("node:test")
const assert = require("node:assert")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawnSync } = require("node:child_process")
const Model = require("../Model.js")

// Runs the real listing command against a fake nmcli.
function list(fake, seconds) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vlans-"))
  fs.writeFileSync(path.join(dir, "nmcli"), "#!/bin/sh\n" + fake + "\n", { mode: 0o755 })
  const [cmd, ...args] = Model.listCommand(seconds)
  const run = spawnSync(cmd, args, {
    env: { PATH: dir + ":" + process.env.PATH },
    encoding: "utf8",
    timeout: 8000
  })
  fs.rmSync(dir, { recursive: true })
  return { run, result: Model.listResult(run.stdout, run.status) }
}

const profiles = (count, detail) => `case "$*" in
  *UUID,TYPE*) i=0; while [ $i -lt ${count} ]; do printf '00000000-0000-0000-0000-%012d:vlan\\n' $i; i=$((i+1)); done; echo "11111111-1111-1111-1111-111111111111:802-3-ethernet" ;;
  *) ${detail || 'echo "connection.id:lab"; echo "vlan.id:5"'} ;;
esac`

test("lists VLAN connections only", () => {
  const { result } = list(profiles(2))
  assert.equal(result.error, "")
  // Same name twice: each row keeps its own UUID.
  assert.deepEqual(result.rows.map(r => [r.name, r.uuid.slice(-1)]), [["lab", "0"], ["lab", "1"]])
  assert.equal(result.truncated, false)
})

test("exactly the maximum is not reported as truncated", () => {
  const { result } = list(profiles(Model.maxVlans))
  assert.equal(result.rows.length, Model.maxVlans)
  assert.equal(result.truncated, false)
})

test("stops at the maximum and says so", () => {
  const { result } = list(profiles(300))
  assert.equal(result.error, "")
  assert.equal(result.rows.length, Model.maxVlans)
  assert.equal(result.truncated, true)
})

test("an oversized detail is an error", () => {
  const { run, result } = list(profiles(1, 'printf "vlan.parent:"; head -c 1000000 /dev/zero | tr "\\0" a'))
  assert.ok(run.stdout.length < 8192, `${run.stdout.length} bytes`)
  assert.notEqual(result.error, "")
})

test("a failed query is an error, not a shorter list", () => {
  for (const fake of ["exit 8", profiles(2, "exit 10"), profiles(1, 'echo "vlan.id:5"; exit 4')]) {
    const { result } = list(fake)
    assert.notEqual(result.error, "", fake)
    assert.deepEqual(result.rows, [])
  }
})

test("a value cannot add columns or rows", () => {
  const { result } = list(profiles(1, 'printf "connection.id:a\\tb\\nforged\\tc\\nvlan.id:5\\n"'))
  assert.equal(result.rows.length, 1)
  assert.deepEqual([result.rows[0].name, result.rows[0].id], ["ab", "5"])
})

test("oversized output is an error, not a partial list", () => {
  const { run, result } = list(profiles(60, 'printf "vlan.parent:"; head -c 3000 /dev/zero | tr "\\0" a'))
  assert.ok(run.stdout.length <= 65536, `${run.stdout.length} bytes`)
  assert.notEqual(result.error, "")
  assert.deepEqual(result.rows, [])
})

test("a stuck query ends at the deadline", () => {
  const start = Date.now()
  const { result } = list(profiles(1, "sleep 30"), 1)
  assert.ok(Date.now() - start < 5000)
  assert.equal(result.error, "NetworkManager did not answer in time")
})

// Runs an action or reader command against a fake nmcli.
function act(fake, command) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vlans-"))
  fs.writeFileSync(path.join(dir, "nmcli"), "#!/bin/sh\n" + fake + "\n", { mode: 0o755 })
  const [cmd, ...args] = command
  const run = spawnSync(cmd, args, { env: { PATH: dir + ":" + process.env.PATH }, encoding: "utf8", timeout: 15000 })
  fs.rmSync(dir, { recursive: true })
  return run
}

test("actions pass arguments through untouched and keep the exit status", () => {
  const run = act('printf "%s|" "$@" >&2; exit 4', Model.actionCommand(["connection", "up", "uuid", "a b; $(id)"]))
  assert.equal(run.status, 4)
  assert.equal(run.stderr, "--wait|45|connection|up|uuid|a b; $(id)|")
})

test("an action has a deadline and a bounded error", () => {
  const stuck = act("sleep 30", Model.actionCommand([], -4))
  assert.equal(Model.actionError("", stuck.status, "x"), "NetworkManager did not answer in time")
  const loud = act("head -c 1000000 /dev/zero >&2; exit 1", Model.actionCommand([]))
  assert.ok(loud.stderr.length <= 4096)
  assert.notEqual(loud.status, 0)
})

test("the monitor forwards one empty line per change and never long text", () => {
  const run = act('echo short; head -c 100000 /dev/zero | tr "\\0" a; echo; sleep 0.3', Model.monitorCommand())
  assert.match(run.stdout, /^\n+$/)
  assert.ok(run.stdout.length < 500, `${run.stdout.length} bytes`)
})

test("the interface reading is cut off with an error", () => {
  const run = act("head -c 1000000 /dev/zero", Model.interfacesCommand())
  assert.ok(run.stdout.length <= 16384)
  assert.notEqual(run.status, 0)
})

// The writer finishes successfully before anyone notices the excess.
test("output just over a cap is an error even if nmcli exits cleanly", () => {
  const filler = n => `head -c ${n} /dev/zero | tr "\\0" a`
  const detail = list(profiles(1, 'echo "vlan.id:5"; ' + filler(4097))).result
  assert.notEqual(detail.error, "")
  const all = list(`case "$*" in *UUID,TYPE*) ${filler(262145)} ;; esac`).result
  assert.notEqual(all.error, "")
  assert.notEqual(act(filler(16385), Model.interfacesCommand()).status, 0)
  assert.equal(act(filler(16384), Model.interfacesCommand()).status, 0)
})
