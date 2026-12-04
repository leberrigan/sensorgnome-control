// Enpi class: interface with environmental sensor
var Fs = require("fs")

// Lifecycle states published to the dashboard as `enpi/state` (aggregated over the data
// sensors) and as `enpi/<sensor>/state`. A station with nothing plugged in must not look
// busy: only a sensor that has actually answered counts as "active", and both the uploader
// and AWS provisioning run only while something is active.
//   active  - a device answered and real readings are being written
//   pending - the sensor script is running but has not yet said what it found
//   error   - the script failed, or a sensor reported a fault
//   no-dev  - the script ran and found no device attached; the sensor has switched
//             itself off, so this is a settled answer and not a transient one
//   off     - the sensor is switched off in enpi-config.json
// Listed most significant first: the aggregate is the first of these that any data sensor is
// currently in, so one working sensor is enough to make the station active.
const STATE_PRECEDENCE = ["active", "pending", "error", "no-dev", "off"]

// A sensor that probes and finds nothing is switched off rather than re-probed: "no device"
// is a settled answer, and re-running the script every few minutes forever to re-learn it
// burns power and fills the log. Plugging a device in later means switching the sensor back
// on from the dashboard.
//
// A script that *crashed* is a different matter -- the failure may be transient -- so those
// are retried with an exponential backoff of 30, 60, 120, 240 s up to MAX_RETRY_SECS.
const RETRY_SECS = 30
const MAX_RETRY_SECS = 300

// Map a raw status line from a sensor script onto a lifecycle state.
function stateFromStatus(status) {
    if (!status) return "pending"
    const s = String(status)
    if (s === "off") return "off"
    if (s === "starting") return "pending"
    // enpi-air.py reports a bare "no-dev" only when none of its three sensors answered.
    // "no-dev-pms5003" and "no-dev-bme-bmp" mean part of the board did answer, so real
    // readings are still being written and the sensor counts as active.
    if (s === "no-dev") return "no-dev"
    if (s.startsWith("no-dev-")) return "active"
    // Uploader faults: no-network, no-bucket, no-secrets, no-data-dir, no-s3-connection,
    // not-provisioned, auth-error, error.
    if (s.startsWith("no-") || s === "not-provisioned" || s.includes("error")) return "error"
    if (s.startsWith("connected") || s === "detected" || s === "done") return "active"
    return "pending"
}

class Enpi {
    constructor(matron, prog) {
        this.matron = matron
        this.prog = prog
        this.child = null
        this.quitting = false
        this.provisioned = false
        this.inetOK = false
        this.state = null       // aggregate state last published as `enpi/state`

        this.lat = null
        this.lon = null
        
        this.uploadsLogFile = '/var/log/enpi/uploader.log'
        this.enpiConfigFile = `${this.prog}/enpi-config.json`
        this.iotConfigFile = `${this.prog}/provisioning/iot-config.json`
        this.CMD_PATH = `${this.prog}/env/bin/python3`
        // PYTHONUNBUFFERED: status lines must reach us as they are printed, not when a
        // pipe buffer happens to fill.
        // BLINKA_SKIP_DEPENDENCY_CHECK: Adafruit Blinka 10 and later check their platform
        // packages at `import board` and prompt on stdin to install whatever is missing.
        // A service has nobody to answer that prompt, so it either hangs the sensor script
        // or, with stdin closed, kills it during import before it can report anything.
        // Skipping the check turns that into an ordinary ImportError, which
        // read_bmp280.py / read_bme280.py catch and report as "error-sensor-lib".
        this.CMD_ENV = { ...process.env, PYTHONUNBUFFERED: 1, BLINKA_SKIP_DEPENDENCY_CHECK: 1 }
        
        this.sensors = this.loadConfig(this.enpiConfigFile)
        this.iot = this.loadConfig(this.iotConfigFile)


        console.log("enpi: Starting enpi.js...")

        // Have to set GPIO 24 to an INPUT because it's sometimes set as an OUTPUT by default
        ChildProcess.execSync('raspi-gpio set 24 ip')

        matron.on("quit", () => this.quit())
        matron.on("devAdded", (dev) => this.devAdded(dev))
        matron.on("devRemoved", (dev) => this.devRemoved(dev))
        
        
        // Publish every sensor's switch position and initial state before anything runs, so
        // the dashboard never shows an unset topic, then start the data sensors that are on.
        // The uploader is deliberately not started here: syncUpload() starts it once a sensor
        // reports that a device actually answered.
        for (const sensor in this.sensors) {
            const s = this.sensors[sensor]
            this.matron.emit(`enpi_${sensor}_toggle`, s.active ? 'on' : 'off')
            this.setStatus(sensor, s.active ? 'starting' : 'off')
        }
        for (const sensor of this.dataSensors()) {
            if (this.sensors[sensor].active) this.start(sensor)
        }

        this.matron.emit(`enpi_upload_config_status`, false)
        //setTimeout(()=>this.provision(),1000)
        this.matron.on("netInet", (status)=>{
            this.inetOK = status === "OK"
            // Only provision a station that has a sensor attached; a bare station should make
            // no AWS calls at all. The other ordering (internet first, sensor later) is
            // handled by updateState().
            if (this.inetOK && this.anyDeviceDetected()) this.provision()
        })

        this.getSoftwareVersion()

        console.log("enpi: enpi.js initiated.")
    }
    loadConfig(filename) {
        return JSON.parse( Fs.readFileSync(filename, "utf8") )
    }
    devRemoved(dev) {
        if (dev?.attr?.radio == "none" && dev?.attr?.type == "SQM-LU") {
            this.toggle("light", "off")
        }
    }
    devAdded(dev) {
        if (dev?.attr?.radio == "none" && dev?.attr?.type == "SQM-LU") {
            // Give the udev rule a moment to create /dev/ttySQM0 before the script opens it.
            setTimeout(() => this.toggle("light", "on"), 1000)
        }
    }
    saveConfig() {
        const toWrite = {} // Copy the object
        const propsToSave = [
            "lineBuffer",
            "script",
            "active",
            "frequency",
            "intervalSecs"
        ]
        for (const sensor in this.sensors) {
            toWrite[sensor] = Object.fromEntries( 
                Object.entries(this.sensors[sensor]).filter(
                    ([key,value]) => propsToSave.includes( key ) 
                )
            )
        }
        Fs.writeFileSync(this.enpiConfigFile, JSON.stringify(toWrite))
    }
    get_upload_logs() {
        const text = ChildProcess.execSync('tail -50 '+this.uploadsLogFile).toString();
        this.matron.emit(`enpi_upload_log`, text)
        console.log(`enpi-upload: read log text (${text.length} lines)`)
    }
    
    // The sensors that report on a piece of hardware. `upload` is excluded everywhere a
    // device is being counted: its status describes the network and the S3 bucket, so letting
    // it in would make a station with nothing attached look active.
    dataSensors() {
        return Object.keys(this.sensors).filter(name => name !== "upload")
    }

    // True once at least one data sensor has answered. This, not the config `active` flags,
    // gates writing files, uploading, and AWS provisioning.
    anyDeviceDetected() {
        return this.state === "active"
    }

    // Single funnel for every sensor status line: publishes the raw status, derives the
    // lifecycle state from it, and keeps the aggregate `enpi/state` and the uploader in step.
    setStatus(sensorName, status) {
        const s = this.sensors[sensorName]
        if (!s) return
        // Remember whether the script itself ever said anything; "starting" and "off" are
        // ours, not the script's, so they don't count. See childDied().
        if (status !== "starting" && status !== "off") s.reportedStatus = true
        s.status = status
        this.matron.emit(`enpi_${sensorName}_status`, status)

        const state = stateFromStatus(status)
        if (state === "active") s.errorCount = 0
        if (s.state !== state) {
            s.state = state
            console.log(`enpi-${sensorName}: state -> ${state} (${status})`)
            this.matron.emit("enpi_sensor_state", sensorName, state)
        }
        // The probe came back empty. Switch the sensor off rather than re-probe forever.
        if (state === "no-dev" && sensorName !== "upload") this.disableNoDevice(sensorName)
        this.updateState()
        // syncUpload() stops and starts `upload` itself, so don't re-enter it from there.
        if (sensorName !== "upload") this.syncUpload()
    }

    // Recompute and publish the aggregate state over the data sensors.
    updateState() {
        const states = this.dataSensors().map(name => this.sensors[name].state || "off")
        const state = STATE_PRECEDENCE.find(st => states.includes(st)) || "off"
        if (state === this.state) return
        this.state = state
        console.log(`enpi: state -> ${state}`)
        this.matron.emit("enpi_state", state)
        // A sensor that has just come up on a station that already has internet still needs
        // provisioning; provision() is a no-op once it has succeeded.
        if (state === "active" && this.inetOK) this.provision()
    }

    // The uploader has nothing to do until a sensor is writing files, and every run costs
    // cellular data, so it follows the aggregate state rather than its own config flag.
    syncUpload() {
        const up = this.sensors.upload
        if (!up) return
        const wanted = this.anyDeviceDetected()
        const running = !!(up.child || up.interval || up.restartTimer)
        if (wanted === running) return
        if (wanted) {
            console.log("enpi-upload: a sensor is active, starting uploader")
            up.active = true
            this.start("upload")   // configures it first if this is the first run
        } else {
            console.log("enpi-upload: no sensor is active, stopping uploader")
            up.active = false
            this.stop("upload")
        }
        this.saveConfig()
    }

    // A sensor whose script reported that nothing is attached is switched off, and the toggle
    // is moved to match so the dashboard shows what happened. The air sensors sit on I2C and a
    // bit-banged UART and raise no udev event, so there is no way to notice a device appearing
    // later short of polling for it; switching the sensor on again is the documented step
    // after plugging one in.
    disableNoDevice(sensorName) {
        const s = this.sensors[sensorName]
        if (!s || !s.active) return
        console.log(`enpi-${sensorName}: no device found, switching off`)
        s.active = false
        this.matron.emit(`enpi_${sensorName}_toggle`, "off")
        // Keep the "no-dev" status rather than letting stop() overwrite it with "off": it is
        // the reason the toggle moved, and the two together read as "looked, found nothing".
        this.stop(sensorName, true)
        this.saveConfig()
    }

    // Seconds to wait before re-running a script that exited. Only faults are retried now;
    // "no device" switches the sensor off instead, so it never reaches here.
    restartDelay(s) {
        s.errorCount = (s.errorCount || 0) + 1
        return Math.min(RETRY_SECS * 2 ** (s.errorCount - 1), MAX_RETRY_SECS)
    }

    scheduleRestart(sensorName, delaySecs) {
        const s = this.sensors[sensorName]
        if (!s) return
        this.clearRestart(sensorName)
        s.restartTimer = setTimeout(() => {
            s.restartTimer = null
            if (s.active) this.start(sensorName)
        }, delaySecs * 1e3)
    }

    clearRestart(sensorName) {
        const s = this.sensors[sensorName]
        if (s?.restartTimer) {
            clearTimeout(s.restartTimer)
            s.restartTimer = null
        }
    }

    configure( sensorName ) {
        const s = this.sensors[sensorName]
        if (!s) return console.log(`enpi: unknown sensor ${sensorName} in config`)
        console.log(`enpi: config: ${sensorName}: ${s.script} ${s.active?"ACTIVE":"INACTIVE"}`)
        if (!s.active) return

        this.matron.emit(`enpi_${sensorName}_toggle`, 'on')
        if (s.configured) this.stop( sensorName )

        this.sensors[sensorName].configured = true
        console.log(`enpi-${sensorName}: configured`)

        this.start( sensorName )
    }

    provision() {
        if (this.provisioned) return

        let log = ""
        let lineBuffer = ""

        const proc = ChildProcess.spawn(this.CMD_PATH, [`${this.prog}/provisioning/provision-device.py`])

        proc.stdout.on("data", (data) => {
            lineBuffer += data.toString()
            const lines = lineBuffer.split('\n')
            lineBuffer = lines.pop()
            for (const line of lines) {
                if (!line.trim()) continue
                console.log("enpi: provision:", line)
                log += "\n" + line
                this.matron.emit("enpi_update_log", log)
                try {
                    const msg = JSON.parse(line)
                    if (msg[0] === "status") {
                        const status = msg[1]
                        this.matron.emit("enpi_provisioning_status", status)
                        if (status === "already-provisioned" || status === "provisioned") {
                            this.provisioned = true
                        }
                        if ((status === "provisioned" || status === "already-provisioned") && msg[2]) {
                            this.matron.emit("enpi_provisioning_info", msg[2])
                        }
                    } else if (msg[0] === "error") {
                        this.matron.emit("enpi_provisioning_status", `error: ${msg[1]}`)
                    }
                } catch (e) {
                    console.log("enpi: provision: bad JSON:", line)
                }
            }
        })

        proc.stderr.on("data", (data) => {
            const text = data.toString()
            console.log("enpi: provision stderr:", text)
            log += "\n" + text
            this.matron.emit("enpi_update_log", log)
        })

        proc.on("error", (err) => {
            console.log("enpi: provision error:", err)
            this.matron.emit("enpi_provisioning_status", "error")
        })

        proc.on("close", (code) => {
            const text = code === 0
                ? "Provisioning completed successfully."
                : `Provisioning failed with exit code ${code}.`
            console.log("enpi: provision close:", text)
            log += "\n" + text
            this.matron.emit("enpi_update_log", log)
        })
    }

    start(sensorName) {
        const s = this.sensors[sensorName]
        if (!s) return console.log(`enpi: start: unknown sensor ${sensorName}`)
        // Checked before s.child, because a process that has been killed but has not exited
        // yet still has one. Starting now would just be refused and nothing would re-arm it,
        // which is how a sensor switched off and straight back on used to stay off;
        // childDied() picks the deferred start up instead.
        if (s.quitting) {
            console.log(`enpi-${sensorName}: Waiting for the old process to exit before starting`)
            s.startAfterQuit = true
            return
        }
        if (s.child) return console.log(`enpi-${sensorName}: Already running`)
        if (!s.configured) {
            console.log(`enpi-${sensorName}: Not yet configured.`)
            return this.configure( sensorName )
        }

        console.log("Enpi: Starting", this.CMD_PATH, `${this.prog}/${s.script}`)

        this.clearRestart(sensorName)
        s.reportedStatus = false
        this.setStatus(sensorName, 'starting')
        s.child = ChildProcess.spawn(this.CMD_PATH, [`${this.prog}/${s.script}`],
            { env: this.CMD_ENV, stdio: ["ignore", "pipe", "pipe"] })
            .on("exit", () => this.childDied(sensorName))
            .on("kill", () => this.childDied(sensorName))
            .on("error", () => this.childDied(sensorName))

        s.child.stdout.on("data", chunk => {
            s.lineBuffer += chunk.toString()
            const lines = s.lineBuffer.split('\n')
            s.lineBuffer = lines.pop() // hold back incomplete last line

            for (const line of lines) {
                if (!line.trim()) continue
                try {
                    const data = JSON.parse(line)
                    if (data[0] == "status") {
                        console.log(`enpi-${sensorName}: status:`, data[1])
                        this.setStatus(sensorName, data[1])
                    } else {
                        console.log(`enpi-${sensorName}: got data:`, line)
                        this.matron.emit(`enpi_${sensorName}_gotData`, data)
                    }
                    if (sensorName == "upload") this.get_upload_logs()
                } catch(e) {
                    console.log(`enpi-${sensorName}: bad JSON:`, line)
                }
            }
        })
        s.child.stdout.on("error", () => {})

        s.child.stderr.on("data", x => {
            for (const line of x.toString().split('\n')) {
                if (line.trim()) console.log(`enpi-${sensorName}.py stderr:`, line)
            }
        })
        s.child.stderr.on("error", () => {})

        if (s.intervalSecs > 0) {
            console.log(`enpi-${sensorName}: Waiting for ${s.intervalSecs} seconds before running again.`)
            if (s.interval) clearInterval(s.interval)
            s.interval = setInterval(()=>{
                this.start(sensorName)
            }, s.intervalSecs * 1e3)
        }
    }

    // keepStatus leaves the published status alone instead of replacing it with "off". Used by
    // disableNoDevice(), where "no-dev" is the informative value and "off" would hide it.
    stop(sensorName, keepStatus = false) {
        console.log(`enpi-${sensorName}: Quitting sensor process...`)
        const s = this.sensors[sensorName]
        this.clearRestart(sensorName)
        if (s?.interval) {
            console.log(`enpi-${sensorName}: Clearing interval`)
            clearInterval(s.interval)
            // Cleared handles must not be left behind: syncUpload() reads s.interval to tell
            // whether the uploader's timer is still running.
            s.interval = null
        }
        if (!s || !s.child) {
            if (!keepStatus) this.setStatus(sensorName, "off")
            console.log(`enpi-${sensorName}: Sensor process already inactive`)
            return
        }
        s.quitting = true
        s.startAfterQuit = false
        s.child.kill()
        if (!keepStatus) this.setStatus(sensorName, "off")
    }

    childDied(sensorName) {
        const s = this.sensors[sensorName]
        if (!s) return
        console.log(`enpi-${sensorName}.py exited`)
        s.child = null
        const wasQuitting = s.quitting
        s.quitting = false

        // A script that exited without printing a single status line told us nothing about
        // the hardware. Say so, rather than leaving a stale "starting" on the dashboard for
        // the rest of the station's uptime.
        if (!wasQuitting && !s.reportedStatus) this.setStatus(sensorName, "error")

        // A start was requested while this process was still shutting down.
        if (s.startAfterQuit) {
            s.startAfterQuit = false
            if (s.active) return this.start(sensorName)
        }

        if (!s.active) return
        if (s.intervalSecs > 0) {
            // A timed one-shot (the uploader); its interval will run it again.
            console.log(`enpi-${sensorName}.py exited as expected.`)
            return
        }

        // Re-run on the probe/backoff schedule for whatever the script last reported.
        const delay = this.restartDelay(s)
        console.log(`enpi-${sensorName}: re-running in ${delay}s (state=${s.state})`)
        this.scheduleRestart(sensorName, delay)
    }
    quit() {
        for (const sensor of Object.keys(this.sensors)) {
            this.stop(sensor)
        }
    }
        
    getEnpiVersion() {
        try {
            return ChildProcess.execSync(
                'python3 - << "EOF"\n' +
                'import sys\n' +
                'sys.path.insert(0, "/opt/sensorgnome/enpi")\n' +
                'from enpi import __version__\n' +
                'print(__version__)\n' +
                'EOF'
            ).toString().trim();
        } catch (err) {
            return null;
        }
    }

    getSoftwareVersion() {
        const version = this.getEnpiVersion()

        this.matron.emit('enpi_version', version);
    }
    updateSoftware() {

        let log = ""
        
        const url = "https://raw.githubusercontent.com/sensorgnome-org/enviroPi/sensorgnome/update.sh";

        // 1. Spawn curl
        const curl = ChildProcess.spawn("curl", ["-sSL", url]);

        // 2. Spawn sudo bash
        const proc = ChildProcess.spawn("sudo", ["bash"], {stdio: ["pipe", "pipe", "pipe"]});

        // 3. Pipe curl → bash
        curl.stdout.pipe(proc.stdin);

        // 4. Capture stdout (echo output)
        proc.stdout.on("data", (data) => {
            const text = data.toString()
            console.log("enpi: ", text)
            log += "\n" + text
            this.matron.emit("enpi_update_log",log)   // or send to UI / logger
        });

        // 5. Capture stderr
        proc.stderr.on("data", (data) => {
            const text = data.toString();
            console.log("enpi: ", text)
            log += "\n" + text
            this.matron.emit("enpi_update_log",log)   // or send to UI / logger
        });

        // 6. Error handling
        curl.on("error", (err) => {
            console.log("enpi: ", err)
            log += "\n" + err
            this.matron.emit("enpi_update_log", log)   // or send to UI / logger
            console.error("curl failed:", err);
        });

        // 7. Exit handling
        proc.on("close", (code) => {
            let text
            if (code === 0) {
                text = "Update script completed successfully."
            } else {
                text = `Update script failed with exit code ${code}.`
            }
            console.log("enpi: ", text)
            log += "\n" + text
            this.matron.emit("enpi_update_log",log)   // or send to UI / logger
        })

        this.getSoftwareVersion()
    }

    set(setting_path, value) {
        console.log(`enpi: received setting: ${setting_path} -> ${value}`)
        const [sensor, setting] = setting_path.split('/')
        switch (setting) {
            case "toggle":
                this.toggle(sensor, value)
                break
            case "force":
                this.start(sensor)
                break
        }
    }

    toggle(sensor, value = "off") {
        const s = this.sensors[sensor]
        if (!s) return console.log(`enpi: toggle: unknown sensor ${sensor}`)
        const on = value === "on"
        s.active = on
        // The FlexDash Toggle is a controlled widget: it only moves when the topic it is bound
        // to changes. Without this echo the switch sticks where it was and every further click
        // sends the same value again, so a sensor switched off could never be switched back on.
        this.matron.emit(`enpi_${sensor}_toggle`, on ? "on" : "off")
        if (on) {
            s.errorCount = 0
            this.start(sensor)   // configures the sensor first if it has not been yet
        } else {
            this.stop(sensor)
        }
        // Whether the uploader should run follows from the sensors' states, which stop() and
        // the scripts' own status lines keep up to date through setStatus().
        this.syncUpload()
        this.saveConfig()
    }
}


exports.Enpi = Enpi