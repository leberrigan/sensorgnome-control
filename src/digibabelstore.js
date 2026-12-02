// digibabelstore - remember how each DigiBabel receiver is configured, keyed by its
// serial number.
//
//   A DigiBabel reports its serial number (read config: COMMAND_CODE 0x0C,
//   OPERATION_CODE 0x01) but nothing at all about its RF configuration -- bit rate,
//   frequency deviation and payload format cannot be read back off the hardware. The
//   only way to know what a receiver is set to is to remember what was last written to
//   it, which is what this store does, in /etc/sensorgnome/digibabel.json.
//
//   Two things make that harder than it sounds:
//
//     - A DBU-1 only picks up new RF parameters after a physical power cycle. The RF
//       module reset (COMMAND_CODE 0x11) that latches them on a DBU-1a does nothing on
//       a DBU-1. So when a DBU-1's remembered configuration differs from what its port
//       is configured for, the new configuration is written and the receiver is flagged
//       as needing a power cycle -- which only the person standing next to it can do.
//
//     - Every DBU-1 ships with the same serial number (FACTORY_SERIAL below), so the
//       key is not unique until the serial is rewritten with the set-serial-number
//       command. Two attached receivers reporting the same serial are indistinguishable,
//       so that serial's record is deleted and not written again until the clash is
//       resolved: a record that might describe either of two dongles is worse than no
//       record, because it would be trusted to skip a reconfigure.
//
//   Each record holds two configurations:
//     configured -- what was last written to the receiver
//     applied    -- what the receiver is believed to actually be running
//   They differ only for a DBU-1 between the write and the power cycle, and
//   powerCyclePending() is derived from the difference rather than stored separately,
//   so the two can't drift apart.

const Fs = require('fs')
const Crypto = require('crypto')

// The serial number every DBU-1 leaves the factory with. Seeing it means the receiver
// is a DBU-1 whose serial has never been rewritten, so it is both a model marker and a
// guarantee that the serial is not unique.
const FACTORY_SERIAL = 0x10B20749

// Receiver models. DBU-1 needs a power cycle to apply new RF parameters; DBU-1a
// latches them with the RF module reset. UNKNOWN is a receiver whose model has not
// been established yet -- treated as a DBU-1, since prompting for a power cycle that
// wasn't needed is better than silently running the wrong configuration.
const MODEL_DBU1 = 'DBU-1'
const MODEL_DBU1A = 'DBU-1a'
const MODEL_UNKNOWN = 'unknown'

// On-disk format version, so a later layout change can migrate rather than guess.
const STORE_VERSION = 1

// A device added within this long of process start is sg-control's own startup sweep of
// the devices that were already plugged in, not someone plugging one in. Only the
// latter is evidence of a power cycle. See notePowerCycled().
const STARTUP_SWEEP_MS = 30000

// The settings that make up a receiver configuration, in the spelling acquisition.json
// uses. Listed explicitly so a record only ever holds these, whatever else is in the
// settings object handed in.
const CONFIG_KEYS = ['encoding', 'extended_payload']

// Format a serial number as the 8 upper-case hex digits used for record keys. Quoted
// with a 0x prefix in logs, but stored bare so the keys stay easy to match and sort.
function serialKey(serial) {
  return (serial >>> 0).toString(16).padStart(8, '0').toUpperCase()
}

function serialText(serial) {
  return `0x${serialKey(serial)}`
}

// Keep only the configuration keys, so comparisons don't trip over extra fields that a
// settings object picked up elsewhere (e.g. the `ports` map from acquisition.json).
function configOf(settings) {
  const out = {}
  for (const k of CONFIG_KEYS) if (settings && k in settings) out[k] = settings[k]
  return out
}

function sameConfig(a, b) {
  if (!a || !b) return false
  return CONFIG_KEYS.every(k => a[k] === b[k])
}

class DigiBabelStore {
  constructor(matron, path) {
    // matron is only used to announce that the store changed, so the developer-mode
    // "Known devices" view can be republished. Optional: the store works without it,
    // it just goes unwatched.
    this.matron = matron || null
    this.path = path
    this.dongles = {} // persisted records, keyed by serialKey()
    // Live, not persisted: which ports are currently reporting which serial. More than
    // one port on a serial is the clash described in the file header -- a set rather
    // than a single port because every DBU-1 reports the factory serial, so three or
    // four of them can be attached at once.
    this.claims = new Map() // serialKey -> Set of ports
    this.startedAt = Date.now()
    this._load()
  }

  // ===== persistence

  _load() {
    // A missing file is the normal first-boot case. A corrupt one is logged and
    // replaced rather than thrown, so a bad file can't stop receivers coming up: the
    // cost is re-writing each receiver's configuration once and asking for a power
    // cycle, which is also what a first boot does.
    let text
    try {
      text = Fs.readFileSync(this.path).toString()
    } catch (e) {
      if (e.code !== 'ENOENT') console.log(`DigiBabelStore: cannot read ${this.path}: ${e.message}`)
      else console.log(`DigiBabelStore: no ${this.path} yet, starting empty`)
      return
    }
    try {
      const d = JSON.parse(text)
      if (d?.version !== STORE_VERSION) {
        console.log(`DigiBabelStore: ${this.path} has version ${d?.version}, ` +
                    `expected ${STORE_VERSION}; starting empty`)
        return
      }
      for (const [key, rec] of Object.entries(d.dongles ?? {})) {
        if (!/^[0-9A-F]{8}$/.test(key)) {
          console.log(`DigiBabelStore: ignoring record '${key}' (not a serial number)`)
          continue
        }
        this.dongles[key] = {
          model: [MODEL_DBU1, MODEL_DBU1A].includes(rec?.model) ? rec.model : MODEL_UNKNOWN,
          configured: configOf(rec?.configured),
          applied: configOf(rec?.applied),
          last_port: rec?.last_port ?? null,
          last_seen: rec?.last_seen ?? null,
          last_written: rec?.last_written ?? null,
        }
      }
      console.log(`DigiBabelStore: loaded ${Object.keys(this.dongles).length} ` +
                  `receiver record(s) from ${this.path}`)
    } catch (e) {
      console.log(`DigiBabelStore: cannot parse ${this.path} (${e.message}); starting empty`)
      this.dongles = {}
    }
  }

  // Everything that is persisted, in the exact shape the file on disk has. _save() and
  // the developer-mode "Known devices" view both read it from here, so what the dashboard
  // shows is by construction what would be written to the store file. Returns a copy, so a
  // caller holding on to it cannot reach into the live records.
  snapshot() {
    return JSON.parse(JSON.stringify({ version: STORE_VERSION, dongles: this.dongles }))
  }

  _save() {
    // Written to a temporary file and renamed, so losing power mid-write leaves the
    // previous file intact rather than a truncated one. A truncated file would be
    // read as "no records" and quietly ask for a power cycle of every receiver.
    const tmp = `${this.path}.tmp`
    const data = JSON.stringify(this.snapshot(), null, 2)
    try {
      Fs.writeFileSync(tmp, data + '\n')
      Fs.renameSync(tmp, this.path)
    } catch (e) {
      console.log(`DigiBabelStore: cannot write ${this.path}: ${e.message}`)
    }
    // Announced even if the write failed: the records in memory are what the daemon is
    // acting on, so they are what the developer view should show.
    this.matron?.emit("digibabelStore")
  }

  // ===== records

  get(serial) { return this.dongles[serialKey(serial)] }

  // Drop a receiver's record. Used when a serial turns out to describe more than one
  // attached receiver: see the file header.
  forget(serial) {
    const key = serialKey(serial)
    if (!(key in this.dongles)) return false
    delete this.dongles[key]
    console.log(`DigiBabelStore: forgetting ${serialText(serial)} (record no longer trustworthy)`)
    this._save()
    return true
  }

  // Note that a receiver has been seen on a port, creating its record if it is new.
  // `model` only ever sharpens what is known: a model already recorded is not replaced
  // by MODEL_UNKNOWN.
  noteSeen(serial, { model, port } = {}) {
    const key = serialKey(serial)
    const rec = this.dongles[key] ?? {
      model: MODEL_UNKNOWN, configured: {}, applied: {},
      last_port: null, last_seen: null, last_written: null,
    }
    if (model && model !== MODEL_UNKNOWN) rec.model = model
    if (port != null) rec.last_port = port
    rec.last_seen = new Date().toISOString()
    this.dongles[key] = rec
    this._save()
    return rec
  }

  // Record that `settings` have been written to a receiver. `latched` says whether the
  // receiver has already started using them -- true for a DBU-1a, whose RF module reset
  // applies them straight away, false for a DBU-1, which needs a power cycle first.
  noteWritten(serial, settings, { latched } = {}) {
    const key = serialKey(serial)
    const rec = this.dongles[key]
    if (!rec) return null // clashing serial: deliberately not remembered
    rec.configured = configOf(settings)
    if (latched) rec.applied = configOf(settings)
    rec.last_written = new Date().toISOString()
    this._save()
    return rec
  }

  // Record that a receiver is already running `settings`, so nothing is outstanding for
  // it. Used when a port's configuration turns out to match what its receiver already
  // runs, which includes a setting being changed and then changed back before anyone
  // got around to the power cycle: the write never needed to happen, so what was
  // written must not be left looking outstanding.
  noteMatches(serial, settings) {
    const rec = this.dongles[serialKey(serial)]
    if (!rec) return null
    const config = configOf(settings)
    if (sameConfig(rec.applied, config) && sameConfig(rec.configured, config)) return rec
    rec.applied = config
    rec.configured = { ...config }
    this._save()
    return rec
  }

  // Record that a receiver has been power cycled, so what was written to it is now what
  // it is running.
  notePowerCycled(serial) {
    const key = serialKey(serial)
    const rec = this.dongles[key]
    if (!rec || sameConfig(rec.applied, rec.configured)) return false
    rec.applied = { ...rec.configured }
    console.log(`DigiBabelStore: ${serialText(serial)} came back after a power cycle; ` +
                `now running ${JSON.stringify(rec.applied)}`)
    this._save()
    return true
  }

  // Does a receiver hold a written configuration it has not started using yet?
  powerCyclePending(serial) {
    const rec = this.dongles[serialKey(serial)]
    if (!rec) return false
    return !sameConfig(rec.applied, rec.configured)
  }

  // Is this device-added event someone plugging a receiver in, rather than sg-control's
  // own sweep of what was already attached when it started? Only the former says the
  // receiver has been through a power cycle: on a daemon restart the receivers never
  // lost power, and treating that as a power cycle would clear the flag while the
  // receiver was still running its old configuration.
  isHotplug() {
    return Date.now() - this.startedAt > STARTUP_SWEEP_MS
  }

  // ===== live claims

  // Note that a port is reporting a serial, and return the other ports already
  // reporting it -- empty when this port has the serial to itself. Re-claiming from the
  // same port is always clean.
  claim(serial, port) {
    const key = serialKey(serial)
    let ports = this.claims.get(key)
    if (!ports) this.claims.set(key, ports = new Set())
    const others = [...ports].filter(p => String(p) !== String(port))
    ports.add(port)
    return others
  }

  // Drop whatever a port was reporting, on unplug. Returns the serials whose set of
  // ports changed, so the caller can re-check the receivers that were clashing with it.
  release(port) {
    const affected = []
    for (const [key, ports] of this.claims) {
      let dropped = false
      for (const p of ports) if (String(p) === String(port)) { ports.delete(p); dropped = true }
      if (!dropped) continue
      affected.push(key)
      if (ports.size === 0) this.claims.delete(key)
    }
    return affected
  }

  // Which ports are currently reporting this serial.
  portsFor(serial) {
    return [...(this.claims.get(serialKey(serial)) ?? [])]
  }

  // ===== serial allocation

  // Pick a serial number for a receiver whose own is not unique. Avoids the factory
  // serial, the reserved all-zeros/all-ones values, and every serial already known or
  // claimed, so a rewrite cannot create the clash it is meant to resolve.
  randomSerial() {
    for (let tries = 0; tries < 1000; tries++) {
      const candidate = Crypto.randomInt(1, 0xFFFFFFFF) >>> 0
      const key = serialKey(candidate)
      if (candidate === FACTORY_SERIAL) continue
      if (key in this.dongles) continue
      if (this.claims.has(key)) continue
      return candidate
    }
    throw new Error('DigiBabelStore: could not find an unused serial number')
  }
}

module.exports = DigiBabelStore
module.exports.DigiBabelStore = DigiBabelStore
module.exports.FACTORY_SERIAL = FACTORY_SERIAL
module.exports.MODEL_DBU1 = MODEL_DBU1
module.exports.MODEL_DBU1A = MODEL_DBU1A
module.exports.MODEL_UNKNOWN = MODEL_UNKNOWN
module.exports.STORE_VERSION = STORE_VERSION
module.exports.STARTUP_SWEEP_MS = STARTUP_SWEEP_MS
module.exports.serialKey = serialKey
module.exports.serialText = serialText
module.exports.configOf = configOf
module.exports.sameConfig = sameConfig
