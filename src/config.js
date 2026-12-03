// config.js - manage configuration, including deployment and acquisition

var Fs = require("fs")
var Fsp = require("fs").promises

// fields that can be updated
const UPDATABLE = [ 'label', 'memo', 'lotek_freq', 'agc', 'burstfinder', 'rtlsdr', 'gnuradio_enabled',
                    'digibabel', 'disable_uploads', 'developer_mode']

// DigiBabel RF settings. encoding selects the over-the-air sync word / frequency
// deviation / bit rate set; extended_payload selects the extended payload format.
// Valid encodings are mirrored from digibabel.js.
const DIGIBABEL_ENCODING_25 = 'ctt'
const DIGIBABEL_ENCODING_100 = 'lotek'
const DIGIBABEL_ENCODINGS = [DIGIBABEL_ENCODING_25, DIGIBABEL_ENCODING_100]
const DIGIBABEL_DEFAULTS = { encoding: DIGIBABEL_ENCODING_25, extended_payload: true }

// Each DigiBabel receiver is configured independently, keyed by its USB port number
// (the same key used for per-port plans and gain settings). acquisition.json holds
//   digibabel: { encoding, extended_payload, ports: { "<port>": { encoding, ... } } }
// where the top-level pair is the station-wide default used by any port without an
// entry in `ports`. The old station-wide-only file (no `ports` key) therefore keeps
// working unchanged, and a port reverts to the default when its entry is removed.

// Coerce one settings object, filling anything missing or invalid from `fallback`.
function normalizeDigibabelSettings(src, fallback = DIGIBABEL_DEFAULTS, where = '') {
    const out = { ...DIGIBABEL_DEFAULTS, ...fallback }
    if (src && typeof src === 'object') {
        if ('encoding' in src) {
            if (DIGIBABEL_ENCODINGS.includes(src.encoding)) out.encoding = src.encoding
            else console.log(`Acquisition: invalid digibabel${where}.encoding ` +
                             `'${src.encoding}', using '${out.encoding}'`)
        }
        if ('extended_payload' in src) out.extended_payload = !!src.extended_payload
    }
    return out
}

// Whether vamp-alsa-host can run a plan, i.e. whether it has at least one VAMP plugin
// to load. The airspy and airspyhf plans list `detect_pulses.py`, a GnuRadio plugin that
// VAH cannot load: it exits with code 11 and the device re-enumerates in a loop, so those
// plans are GRH-only. The rtlsdr / funcubePro / funcubeProPlus plans list
// `lotek-plugins.so`, which VAH loads fine. A plan with no plugins at all (usbAudio) is
// plain VAH recording, so it qualifies.
//
// This deliberately does NOT look at `plan.pulseFinder`. That field records which host the
// plan *wants*, and the dashboard's GRH/VAH toggle writes it (see setPortPlan below), so
// reading it here would make the user's own GRH switch look like a GRH-only plan and block
// the way back to VAH.
function planSupportsVAH(plan) {
    if (!plan) return false
    const plugins = plan.plugins
    if (!Array.isArray(plugins) || plugins.length === 0) return true
    return plugins.some(pl => !/\.py$/i.test(String(pl?.library ?? '')))
}

// Resolve the settings for one port out of an emitted/stored `digibabel` object.
// Exported so digibabel.js can resolve its own port from the "acquisition" event.
function digibabelSettingsFor(digibabel, port) {
    const base = normalizeDigibabelSettings(digibabel)
    return normalizeDigibabelSettings(digibabel?.ports?.[String(port)], base, `.ports.${port}`)
}

// Acquisition settings for receivers and other sensors, including operating plans
class Acquisition {
    constructor(path) {
        this.path = path
        try {
            let text = Fs.readFileSync(path).toString()
            text = text.replace(/\/\/.*$/mg, "") // remove trailing '//' comments
            var d = JSON.parse(text)
            // handle upgrade when we switched from short_label to label in rc-6
            if (d.short_label && !d.label) {
                d.label = d.short_label
                delete d.short_label
            }
            // ensure AGC enable is defined
            d.agc = !!d.agc
            // ensure gnuradio_enabled is defined, default off
            if (d.gnuradio_enabled === undefined) d.gnuradio_enabled = false
            // ensure the upload kill-switch is defined, default off (i.e. uploads enabled).
            // Coerced to a bool so a hand-edited file can't leave a string here that the
            // dashboard toggle and motus_up would then read as truthy.
            d.disable_uploads = !!d.disable_uploads
            // ensure the developer-mode flag is defined, default off. Coerced to a bool for
            // the same reason as disable_uploads: a hand-edited file shouldn't be able to
            // leave a string here that consumers read as truthy.
            d.developer_mode = !!d.developer_mode
            // insert default burstfinder output settings
            const bf_def = {
                filter_file: false,
                filter_ui: false,
                method: 'burstfinder',
                both_ui: false,
            }
            d.burstfinder = {...bf_def, ...d.burstfinder}

            // insert default DigiBabel RF settings, and drop anything invalid so a
            // hand-edited file can't push a bogus encoding at the receiver. The
            // per-port overrides in `ports` are validated against the station default.
            const dbBase = normalizeDigibabelSettings(d.digibabel)
            const dbPorts = {}
            for (const [port, cfg] of Object.entries(d.digibabel?.ports ?? {})) {
                if (!/^\d+$/.test(String(port))) {
                    console.log(`Acquisition: ignoring digibabel.ports entry '${port}' ` +
                                `(not a port number)`)
                    continue
                }
                dbPorts[String(port)] =
                    normalizeDigibabelSettings(cfg, dbBase, `.ports.${port}`)
            }
            d.digibabel = { ...dbBase, ports: dbPorts }

            // devModeOverrides is derived state, not a setting: it is rebuilt from the
            // port-specific plan entries just below and _saveToFile() never writes it, so
            // a value in the file does nothing. Drop it rather than let it sit there
            // looking authoritative in the dashboard's acquisition view.
            if (d.devModeOverrides) {
                console.log("Acquisition: ignoring devModeOverrides from " + path +
                            " (derived from the port-specific entries in plans, not stored)")
                delete d.devModeOverrides
            }

            // log some info
            for (let j in d) this[j] = d[j]
            // Per-port GRH/VAH choices, in memory only, rebuilt here from the port-specific
            // plan entries that setPortPlan() writes -- those are what actually survive a
            // restart. Keep this consistent with them; nothing else persists it.
            this.devModeOverrides = {}
            for (const p of (this.plans || [])) {
                if (/^\d+$/.test(p.key.port)) {
                    this.devModeOverrides[p.key.port] = p.pulseFinder === 'gnuradio' ? 'GRH' : 'VAH'
                }
            }
            console.log(`lotek freq: ${this.lotek_freq}`)
            console.log(`enableAGC: ${this.agc}`)
            if (this.lotek_freq) this.fix_freq(this.lotek_freq)
            console.log(`Aquisition: found ${this.plans.length} plans`)
            this.emitAll()
        } catch (e) {
            console.log("Error loading acquisition.txt:", e)
            throw e
        }
    }    
    
    // lookup returns the LAST plan matching the given device type and port.
    // Last-match means port-specific entries appended at the end of plans override wildcards.
    lookup(port, devType) {
        let result = null
        for (const p of this.plans) {
            try {
                if (String(port).match(new RegExp(p.key.port)) &&
                    String(devType).match(new RegExp(p.key.devType)))
                {
                    result = { devLabel: `p${port}`, plan: p }
                }
            } catch { /* ignore malformed regex */ }
        }
        return result
    }

    // Create or update a port-specific plan entry for the given port and devType.
    // changes: { pulseFinder: 'gnuradio'|null, devParams: { paramName: value, ... } }
    // null pulseFinder deletes the field (reverts to VAH on base-GRH plans).
    setPortPlan(port, devType, changes) {
        const portStr = String(port)
        let plan = this.plans.find(p =>
            p.key.port === portStr &&
            (() => { try { return String(devType).match(new RegExp(p.key.devType)) } catch { return false } })()
        )
        if (!plan) {
            // Clone the last-matching base plan and pin it to this port
            const base = this.lookup(portStr, devType)?.plan
            if (!base) return
            plan = JSON.parse(JSON.stringify(base))
            plan.key = { port: portStr, devType: base.key.devType }
            this.plans.push(plan)
        }
        if ('pulseFinder' in changes) {
            if (changes.pulseFinder === null) delete plan.pulseFinder
            else plan.pulseFinder = changes.pulseFinder
        }
        if (changes.devParams) {
            for (const [name, value] of Object.entries(changes.devParams)) {
                const dp = (plan.devParams || []).find(p => p.name === name)
                if (dp) dp.schedule.value = value
            }
        }
        this._saveToFile()
    }

    // Remove port-specific plan entries for the given port (all devTypes).
    // Returns true if anything was removed.
    resetPortPlan(port) {
        const portStr = String(port)
        const before = this.plans.length
        this.plans = this.plans.filter(p => p.key.port !== portStr)
        if (this.plans.length !== before) { this._saveToFile(); return true }
        return false
    }

    // Remove all port-specific entries (those whose key.port is a bare port number).
    // Returns true if anything was removed.
    resetAllPortPlans() {
        const before = this.plans.length
        this.plans = this.plans.filter(p => !/^\d+$/.test(p.key.port))
        if (this.plans.length !== before) { this._saveToFile(); return true }
        return false
    }

    // ===== DigiBabel RF settings, per receiver

    // Resolved settings for one DigiBabel port: its own override if it has one,
    // otherwise the station-wide default. Never returns the `ports` sub-object.
    digibabelFor(port) {
        return digibabelSettingsFor(this.digibabel, port)
    }

    // Apply changes to ONE DigiBabel port, leaving every other port alone, then
    // persist and re-emit "acquisition" so that port's receiver re-applies its RF
    // parameters. changes: { encoding?, extended_payload? }
    setDigibabelPort(port, changes) {
        const portStr = String(port)
        const current = this.digibabelFor(portStr)
        const wanted = normalizeDigibabelSettings({ ...current, ...changes }, current,
                                                  `.ports.${portStr}`)
        if (wanted.encoding === current.encoding &&
            wanted.extended_payload === current.extended_payload &&
            this.digibabel?.ports?.[portStr]) return false
        if (!this.digibabel) this.digibabel = { ...DIGIBABEL_DEFAULTS }
        if (!this.digibabel.ports) this.digibabel.ports = {}
        this.digibabel.ports[portStr] = wanted
        console.log(`Acquisition: digibabel port ${portStr} -> ${wanted.encoding} encoding, ` +
                    `extended payload ${wanted.extended_payload ? 'enabled' : 'disabled'}`)
        this._saveToFile()
        this.emitAll()
        return true
    }

    // Drop a port's override so it follows the station-wide default again.
    resetDigibabelPort(port) {
        const portStr = String(port)
        if (!this.digibabel?.ports?.[portStr]) return false
        delete this.digibabel.ports[portStr]
        this._saveToFile()
        this.emitAll()
        return true
    }

    // update the radio frequencies to a given lotek freq
    fix_freq(f) {
        for (let plan of this.plans) {
            for (let dp of plan.devParams || []) {
                if (dp.name == "frequency") {
                    const freq = f-0.004 // Why is the offset frequency hard-coded like this??
                    console.log(`setting ${plan.key.devType} frequency to ${freq}`)
                    dp.schedule.value = freq
                }
            }
        }
        console.log(`setting module_options.find_tags.params[1] to ${f}`) // Omg this is flaky
        this.module_options.find_tags.params[1] = f
    }

    emitAll() {
        const data = {}
        for (let k of [...UPDATABLE, 'gps'])
            data[k] = this[k]
        TheMatron.emit("acquisition", data)
    }

    // update acquisition object
    update(new_values) {
        console.log("Acquisition: updating", new_values)
        let changed = false
        for (let k of UPDATABLE) {
            if (k in new_values) {
                if (this[k] != new_values[k]) {
                    changed = true
                    this[k] = new_values[k]
                    console.log("Acquisition: updating", k, "to", new_values[k])
                }
            }
        }
        if (changed) {
            this._saveToFile()
            if ('lotek_freq' in new_values) this.fix_freq(new_values.lotek_freq)
            this.emitAll()
        }
    }

    _saveToFile() {
        console.log("Saving ", this.path)
        const data = {}
        for (let k of [...UPDATABLE, 'gps', 'plans', 'module_options'])
            data[k] = this[k]
        try {
            Fs.writeFileSync(this.path + "~", JSON.stringify(data, null, 2))
            try {
                Fs.renameSync(this.path, this.path + ".bak")
            } catch (e) {
                if (e.code != "ENOENT") throw e
            }
            Fs.renameSync(this.path + "~", this.path)
        } catch (e) {
            console.log("ERROR: failed to save acquisition config: ", e)
        }
    }

    // Persist a devParam value change (e.g. gain slider) for a given device type.
    // Updates the in-memory plan and writes acquisition.json atomically.
    updateDevParam(devType, paramName, value) {
        let changed = false
        for (let plan of this.plans) {
            let regex
            try { regex = new RegExp(plan.key.devType) } catch { continue }
            if (!String(devType).match(regex)) continue

            for (let dp of plan.devParams || []) {
                if (dp.name === paramName) {
                    dp.schedule.value = value
                    changed = true
                }
            }

            // For VAH-default plans with a gnuradio sub-object: also sync tuner_gain
            // to gnuradio.gain.rf so the next GRH session starts with the updated value.
            if (plan.gnuradio && paramName === 'tuner_gain') {
                try {
                    const gain = JSON.parse(plan.gnuradio.gain)
                    gain.rf = value
                    plan.gnuradio.gain = JSON.stringify(gain)
                    changed = true
                } catch (e) { /* ignore malformed gain string */ }
            }
        }
        if (changed) {
            console.log(`Acquisition: persisting ${paramName}=${value} for ${devType}`)
            this._saveToFile()
        }
    }

}

module.exports = { Acquisition, DIGIBABEL_ENCODINGS, DIGIBABEL_DEFAULTS,
                   DIGIBABEL_ENCODING_25, DIGIBABEL_ENCODING_100,
                   normalizeDigibabelSettings, digibabelSettingsFor, planSupportsVAH }
