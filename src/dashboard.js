// dashboard - Event listeners and formatters for the web dashboard
// Copyright ©2021 Thorsten von Eicken, see LICENSE

const AR = require('archiver')
const Path = require('path')
const CP = require('child_process')
//const Pam = require('authenticate-pam')
const Fs = require('fs')
const crypto = require('crypto')
const TimeSeries = require('./timeseries.js')
const PpmInterval = require('./ppminterval.js')
const { DIGIBABEL_ENCODING_25, DIGIBABEL_ENCODING_100, planSupportsVAH } = require('./config.js')


const top100k = Fs.readFileSync("/opt/sensorgnome/web-portal/top-100k-passwords.txt").toString().split('\n')

const TAGDBFILE   = "/etc/sensorgnome/SG_tag_database.sqlite" // FIXME: needs to come from main.js...
const wifi_hotspot = "/opt/sensorgnome/wifi-button/wifi-hotspot.sh"
const remote_access = "/etc/sensorgnome/remote.json"
const SixfabUpsHat = "/opt/sensorgnome/ups-hat/ups_manager.py"
const vnstat = "/usr/bin/vnstat"
const ts_dir = "/data/ts"

const LotekFreqs = [ 166.380, 150.100, 151.500 ]

// The same three standard Lotek PPM frequencies, in the order the per-receiver Config
// pop-up offers them, each tagged with the region that uses it. LotekFreqs above is left
// in its own order: the cycling button on the main dashboard steps through it and
// devPortColor() maps its indices to port colours.
const PPM_FREQ_REGIONS = [
    { freq: 166.380, region: "Americas" },
    { freq: 151.500, region: "Australia & Asia" },
    { freq: 150.100, region: "Europe & Africa" },
]
// Choice values are the frequency to 3 decimals, which is also the format published to
// `PPM_FREQ_sel`, so the dropdown shows the station's current setting as selected.
const PPM_FREQ_CHOICES = PPM_FREQ_REGIONS.map(r => r.freq.toFixed(3))
const PPM_FREQ_LABELS  = PPM_FREQ_REGIONS.map(r => `${r.freq.toFixed(3)} MHz — ${r.region}`)

// How many tags the per-tag plot will draw at once. A station can hear more tags than a
// plot can tell apart, so the busiest are drawn and the rest left to the tally table,
// which has room for all of them. Measuring the burst interval that makes a PPM tag worth
// plotting at all is ppminterval.js.
const MAX_TAG_SERIES = 20

// Detection and pulse counts are plotted as a rate rather than as the raw count per bin,
// so that the height of the line means the same thing whichever range is showing. Which
// rate reads honestly depends on how wide the bin is. Over the hour-wide bins of the day
// range, per hour IS the count. Over the 10-second bins of the 5-minute range it
// multiplies a single detection by 360, so one tag heard once draws a spike of "360/hr"
// -- arithmetically right, and a wild extrapolation from a tenth of a minute to an hour.
// Per minute keeps the extrapolation to something the eye can check against a 5-minute
// window. The unit goes to the dashboard with the data (detections/rate_unit) so the
// y-axis says which rate it is currently showing instead of claiming /hr for both.
function rateScale(interval) {
    return interval < 60*1000
        ? { factor: 60*1000 / interval,   unit: '/min' }
        : { factor: 3600*1000 / interval, unit: '/hr' }
}

// DigiBabel developer-mode protocol log: how many lines to keep per receiver, and how
// long to batch publishes for. Sent and received frames share one list per receiver, so
// this is a cap on rows in that receiver's panel, not on messages per direction.
const DIGIBABEL_MSG_LIMIT = 1000
const DIGIBABEL_MSG_FLUSH_MS = 500

// Where each receiver's own log of frames is published: digibabel/msglog/<port>. Kept out
// of the digibabel/messages subtree because that path holds the panel widget array itself
// (see updateDigibabelPanels), and a store node cannot be both an array and a parent.
const DIGIBABEL_MSG_PATH = 'digibabel/msglog'

// The column header published above each receiver's panel, generated from the same column
// spec as the lines themselves so the two cannot drift apart. Required lazily: main.js
// builds the dashboard before it loads digibabel.js, and this is not needed until the
// panels are first built, from start() onwards.
function digibabelMsgHeader() {
    return require('./digibabel.js').MSG_LOG_HEADER
}

// The factory serial number, in the form digibabel.js publishes it (upper-case hex, no
// "0x" prefix). Read out of the store module rather than written out again here, so there
// stays one copy of it. Required lazily for the same reason as the header above.
function digibabelFactorySerialKey() {
    const Store = require('./digibabelstore.js')
    return Store.serialKey(Store.FACTORY_SERIAL)
}

// The operation-code choices offered by the developer-mode "Send command" pop-up, and
// what they are called. The value sent to the server is the choice, not the label.
const DIGIBABEL_CMD_OPS = ["0x00", "0x01"]
const DIGIBABEL_CMD_OP_LABELS = ["0x00 Write", "0x01 Read"]

// Developer-mode view of the DigiBabel config store (/etc/sensorgnome/digibabel.json),
// published as the pretty-printed JSON text of the file's own object so a developer can
// read it straight off the dashboard instead of shelling in. Published empty while
// developer mode is off, so a browser left open does not keep showing stale records.
const KNOWN_DEVICES_KEY = 'developer/known_devices'

// Maps dBm to a human-readable quality label; poor/good are the dBm boundary values.
function signalQuality(dbm, poor, good) {
    if (dbm == null) return 'None'
    if (dbm < poor)  return 'Poor'
    if (dbm < good)  return 'Good'
    return 'Excellent'
}

// Returns a hex colour sweeping red→amber→green across the gauge's dBm range.
// flexdash 0.4.90's color2hhex() only handles hex and Vuetify named colours, not hsl().
function signalColor(dbm, min, max) {
    if (dbm == null) return '#9E9E9E'
    const t = Math.max(0, Math.min(1, (dbm - min) / (max - min)))
    const h = t * 120, s = 0.7, l = 0.4
    const a = s * Math.min(l, 1 - l)
    const f = n => {
        const k = (n + h / 30) % 12
        const c = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1)
        return Math.round(255 * c).toString(16).padStart(2, '0')
    }
    return `#${f(0)}${f(8)}${f(4)}`
}

// Port colour matching usb-port-map.vue's portFill logic.
const COLOR_FSK_25 = '#7C3AED'  // 434 MHz FSK (CTT-encoding receivers)
const COLOR_FSK_100 = '#C552EF'  // 434 MHz FSK (Lotek-encoding receivers)
// Red: a 434 MHz FSK receiver that is not known to be running what it was asked for --
// either its encoding could not be resolved, or (DigiBabel) it is holding a configuration
// it will not use until it is power cycled, or it shares a serial number with another
// attached receiver. One colour for all three because they mean the same thing to whoever
// is looking at the port: do not trust this receiver's settings yet.
const COLOR_FSK_XXX = '#ef5252'
const COLOR_PPM_166 = '#0D9488'  // 166.380 MHz Lotek PPM
const COLOR_PPM_150 = '#0d9447'  // 150.100 MHz Lotek PPM
const COLOR_PPM_151 = '#14940d'  // 151.500 MHz Lotek PPM
const COLOR_PPM_XXX = '#6e940d'  // Other PPM Frequency
const COLOR_OTHER   = '#6B7280' // Other
const COLOR_SERIAL_OK = '#10B981' // A serial number that identifies one receiver

// Colour for a device's port number. `encoding` is only consulted for DigiBabel,
// whose colour follows its configured encoding rather than its (fixed) frequency.
function devPortColor(type, freq, encoding) {
    const t = (type || '').toLowerCase()
    if (t.startsWith('digibabel') && encoding === DIGIBABEL_ENCODING_100)
        return COLOR_FSK_100
    const f = parseFloat(freq)
    if (!isNaN(f) && f > 0) {
        if (f > 430 && f < 436) return COLOR_FSK_25
        if (f == LotekFreqs[0] - 4e-3) return COLOR_PPM_166
        if (f == LotekFreqs[1] - 4e-3) return COLOR_PPM_150
        if (f == LotekFreqs[2] - 4e-3) return COLOR_PPM_151
        if (f > 140 && f < 200) return COLOR_PPM_XXX
        return COLOR_OTHER
    }
    if (t.startsWith('rtlsdr') || t.startsWith('airspy') || t === 'funcubeproplus') return COLOR_FSK_25
    if (t === 'funcubepro' || t === 'usbaudio') return COLOR_PPM_166
    return COLOR_OTHER
}

// Over-the-air mode (modulation @ bit rate) shown in each device panel.
const MODE_FSK_25  = "FSK@25kb/s"
const MODE_FSK_100 = "FSK@100kb/s"
const MODE_PPM     = "PPM@410b/s"

// Labels for the DigiBabel bit-rate toggle. The toggle selects the encoding, but is
// labelled by the bit rate that encoding uses: ctt = 25 kb/s, lotek = 100 kb/s.
const DIGIBABEL_BITRATE_25   = "25 kb/s"
const DIGIBABEL_BITRATE_100 = "100 kb/s"
// Labels for the DigiBabel extended-payload toggle (the published value IS the label).
const DIGIBABEL_PAYLOAD_ON  = "Payload"
const DIGIBABEL_PAYLOAD_OFF = "No payload"

// Mode label for a device. DigiBabel varies with its encoding; CTT/Cornell receivers
// are always 25 kb/s FSK; everything else is a Lotek PPM receiver.
function devModeLabel(type, encoding) {
    const t = (type || '').toLowerCase()
    if (t.startsWith('digibabel'))
        return encoding === DIGIBABEL_ENCODING_100 ? MODE_FSK_100 : MODE_FSK_25
    if (t === 'ctt/cornellrcvr' || t.startsWith('cttv')) return MODE_FSK_25
    return MODE_PPM
}

// Read a named devParam's configured value from the matching acquisition plan.
// Accepts an optional port for port-specific lookup (last-match semantics).
function getAcqParam(devType, paramName, port) {
    const plan = port != null
        ? Acquisition.lookup(String(port), devType)?.plan
        : (() => {
            let last = null
            for (const p of (Acquisition.plans || [])) {
                try { if (new RegExp(p.key.devType).test(devType)) last = p } catch {}
            }
            return last
        })()
    if (!plan) return null
    const param = (plan.devParams || []).find(p => p.name === paramName)
    return param?.schedule?.value ?? null
}

// The Dashboard class communicates between the web UI (FlexDash) and the "core" processing,
// mainly using the "Matron" event system. It consists of a number of handlers divided into two
// groups: the "handleSomeEvent" handlers that react to Matron events and propagate the data to
// the dashboard, and the "handle_dash_some_event" handlers that react to user input events
// from the dashboard and cause some changes to occur.
class Dashboard {

    constructor(matron) {
        this.matron = matron

        // ===== Event listeners
        for (const ev of [
            // normal events funneled through matron (i.e. from app)
            'gotGPSFix', 'chrony', 'gotTag', 'setParam', 'setParamError', 'devAdded', 'devRemoved',
            'df', 'sdcardUse', 'vahData', 'grhData', 'netDefaultRoute', 'netInet', 'netMotus', 'netWifiState',
            'sysmonitorData', 'powerStatus', 'powerGraphs', 'powerMitigation',
            'netHotspotState', 'netWifiConfig', 'portmapFile', 'tagDBInfo', 'motusRecv',
            'motusUploadResult', 'netDefaultGw', 'netDNS', 'lotekFreq', 'netCellState', 'netCellReason', "netScanStatus",
            'netCellInfo', 'netCellConfig', 'cttRadioVersion', 'digibabelRadioVersion', 'digibabelStatus', 'digibabelMsg', 'digibabelCmdResult', 'digibabelSerialResult', 'nanobabelIdentified', 'vahRate', 'vahFrames', 'devState',
            'rtlInfo', 'acquisition', 'gotBurst','airspyInfo',
            "enpi_light_status", "enpi_air_status", "enpi_light_toggle", "enpi_air_toggle","enpi_air_gotData","enpi_light_gotData",
            'enpi_status', 'enpi_sample_rate','enpi_sample_schedule','enpi_aws_buket_name', 'enpi_upload_status',
            'enpi_upload_log','enpi_upload_gotData','enpi_update_log', 'enpi_version',
            'enpi_provisioning_status', 'enpi_provisioning_info',
            'enpi_state', 'enpi_sensor_state',
            
            // dashboard events triggered by a message from FlexDash
            'dash_enpi_toggle','dash_enpi_sample_rate','dash_enpi_sample_schedule','dash_enpi_download',
            'dash_enpi_force_upload','dash_enpi_upload_config', 'dash_enpi_provision',
            'dash_download', 'dash_upload', 'dash_deployment_update', 'dash_enable_wifi',
            'dash_enable_hotspot', 'dash_config_wifi', 'dash_update_portmap', 'dash_creds_update',
            'dash_upload_tagdb', 'dash_df_enable', 'dash_df_tags', 'dash_software_reboot',
            'dash_software_enable', 'dash_software_check', 'dash_software_upgrade',
            'dash_allow_shutdown', 'dash_software_shutdown', 'dash_software_restart',
            'dash_disable_uploads', 'dash_developer_mode',
            'dash_digibabel_ignore_tags', 'digibabelStore',
            'dash_hide_invalid_tags',
            'dash_download_logs', 'dash_ppm_freq_change', 'dash_config_cell', 'dash_toggle_train',
            'dash_remote_cmds', 'dash_detection_range', 'dash_alter_bootCount', 'dash_enable_agc',
            "dash_enpi_air_toggle", "dash_enpi_light_toggle", "dash_enpi_detection_range", "dash_enpi_secrets_file",
            'dash_enpi_update',
            'dash_gnuradio_enabled',
            'dash_show_pulses', 'dash_cellular_priority', 'dash_burstfinder_burst',
            'dash_burstfinder_filter_file', 'dash_burstfinder_filter_ui',
            'dash_burstfinder_method', 'dash_cell_debug', 'dash_cell_scan',
            'dash_scan_carriers', 'dash_scan_carriers_enable',
            'netCellSeenImsi', 'netCellBadImsi', 'dash_cell_bad_imsi',
            'netCellSignal', 'netWifiSignal', 'dash_enable_cell', 'netWifiIP',
            'netWifiNetworks', 'netWifiScanEnabled', 'netCellICCID', 'dash_cellular_iccid_show',
            'dash_wifi_networks_scan',
            'dash_wifi_connect_ssid', 'dash_wifi_connect_password', 'dash_wifi_connect'
        ]) {
            this.matron.on(ev, (...args) => {
                let fn = 'handle_'+ev
                try {
                    if (!(fn in this)) console.log("Missing Dashboard handler:", ev)
                    else if (args.length <= 1) this[fn](...args)
                    else this[fn](...args)
                } catch(e) {
                    console.log(`Handler ${fn} failed:`, e)
                }
            })
        }

        // keep track of data file summary stats
        matron.on("data_file_summary", (stats) => FlexDash.set('data_file_summary', stats))
        matron.on("detection_stats", (hourly, daily) => this.updateDetectionStats(hourly, daily))
        // Global device reset — triggered by a FlexDash button with output "config_reset"
        matron.on("dash_config_reset", () => this.handle_config_reset())

        // 5 minutes of detections in 10 second bins for sparklines
        this.detections = {
            ctt: Array(5*6).fill(null),
            lotek: Array(5*6).fill(null)
        }
        this.detection_log = []

        // direction finding log
        this.df_enable = false
        this.df_tags = {tag1: "1.1", tag2: '78664c3304'}
        this.df_log = []

        // device connection/mode/gain log
        this.devices_log = []

        // DigiBabel protocol message log (developer mode only), one row per frame, keyed
        // by the port the frame travelled over: sent and received frames share a single
        // time-ordered list per receiver, which is what makes a request/response exchange
        // readable. Not persisted; it is a live view and starts empty on restart anyway.
        this.digibabel_msgs = {}              // port -> [line, ...]
        this.digibabel_msgs_dirty = new Set() // ports whose text is waiting to be published
        this.digibabel_msgs_timer = null
        this.digibabel_ignore_tags = true
        // Toggle: leave detections that failed their own integrity check out of the
        // detection log. Off by default, so the log shows everything unless asked.
        this.hide_invalid_tags = false
        // What the developer-mode "Send command" pop-up has been filled in with, per port.
        // The three fields and the send button are separate widgets, so the typed values
        // have to be held somewhere between the last field losing focus and the button
        // being pressed. Everything from one browser arrives over one socket in the order
        // it happened, so a value typed and then sent straight away is the one that goes.
        this.digibabel_cmd = {}   // port -> {command, operation, payload}

        // time-series
        this.ts = {}
        this.tsRefreshInterval = null
        this.uniqueTagBuckets = {} // port -> [{bucket, tags: Set}, ...one per range]
        this.uniqueValidatedTagBuckets = {} // same, but only tags that passed their CRC check
        this.tagBuffer = []        // [{time, port, tagId, lotek, invalid}] rolling window for tally
        this.ppmTags = {}          // PPM tagId -> {times: [ms], interval: secs|null, last: ms}
        this.portMeta = {}         // port -> {portPath} for tally column labels
        Fs.mkdirSync(ts_dir, {recursive: true})
        this.ts_sysmon = {
            cpu:  new TimeSeries(ts_dir, 'sysmon-cpu'),
            temp: new TimeSeries(ts_dir, 'sysmon-temp'),
            mem:  new TimeSeries(ts_dir, 'sysmon-mem'),
            disk: new TimeSeries(ts_dir, 'sysmon-disk'),
        }
        this.handle_dash_detection_range(TimeSeries.ranges[0])
        setInterval(() => this.tsSave(), 60000)

        this.pulse_ts = [] // timestamp of last pulse per port

        // prime some data
        setTimeout(() => {
            this.handle_motusRecv({})
            this.handle_devState()
            this.handle_acquisition(Acquisition)
        }, 1000)

        console.log("Dashboard handlers registered")
    }
    
    start() {
        // register download handler with FlexDash
        FlexDash.registerGetHandler("/data-download/:what", (req, res) => this.data_download(req, res))
        FlexDash.registerGetHandler("/logs-download/:what", (req, res) => this.logs_download(req, res))

        setInterval(() => this.detectionShifter(), 10000)

        //setInterval(() => this.tsGenRandom(), 8300)

        // set (relatively) static data
        this.setDeployment()
        FlexDash.set('acquisition', JSON.stringify(Acquisition, null, 2))
        FlexDash.set('net_hotspot_ssid', Machine.machineID)
        this.setDashCreds({ current_password: "?????????", new_password: "", confirm_new_password: ""})
        this.setRemoteManagement()

        // some static machine info
        FlexDash.set('machineinfo', Machine)
        setTimeout(()=>FlexDash.set('machineinfo', Machine), 15000) // sdCardSize comes delayed
        FlexDash.set('portmap/refimage', this.portmapRefImage())
        FlexDash.set('software/enable', false)
        FlexDash.set('software/enable_upgrade', false)
        FlexDash.set('software/enable_shutdown', false)
        this.allow_poweroff = false
        FlexDash.set("software/available", "Not yet checked...")
        FlexDash.set("software/log", "- empty -")
        this.setDashTrain()
        this.getUptime()
        this.matron.on("gpsSetClock", () => this.getUptime())

        // direction finding info is not saved between restarts...
        FlexDash.set('df_enable', 'OFF')
        FlexDash.set('df_tags', this.df_tags)
        FlexDash.set('df_log', "")
        FlexDash.set('devices_log', "")
        FlexDash.set('digibabel/ignore_tags', this.digibabel_ignore_tags)
        FlexDash.set('detections/hide_invalid', this.hide_invalid_tags)
        FlexDash.set(KNOWN_DEVICES_KEY, "")
        this.updateDigibabelPanels()
        FlexDash.set('rtl_sdr_gain', {})
        FlexDash.set('airspy_gain', {})
        FlexDash.set('lotek_show_pulses', "on")
        this.show_pulses = true
        FlexDash.set('cellular/iccid', '**********************')
        FlexDash.set('wifi/connect/enabled', false)
        FlexDash.set('wifi/ssid', 'No network')

        FlexDash.monitoring = this.monitoring.bind(this)

        //this.startUpsHatUpdater()

        setTimeout(() => this.updateNetUsage(), 10*1000)
        setInterval(() => this.updateNetUsage(), 300*1000)

        this.rebuildDevicePanelWidgets()
    }

    // Build the widget config array for a single device port used by DynamicPanel.
    // Row 1 (cols 1+1+2+2=6): port | port_path | type | status
    // Row 2 (cols 2+2+2=6):    freq[2] | mode[2] | Config button[2]  (radio types only)
    // The Config button pops up the GRH/attn/payload-encoding toggles and dropdowns that
    // used to sit directly in row 2 (see configWidgets below).
    // Widget layout is device-type-specific; cols values map to the 6-column internal grid.
    buildDeviceWidgets(port) {
        const dev = HubMan.devs[port]
        if (!dev) return []
        const typeLow = (dev.attr?.type || '').toLowerCase()

        const isCTT       = typeLow === 'ctt/cornellrcvr' || typeLow.startsWith('cttv')
        const isDigiBabel = typeLow.startsWith('digibabel')
        const isNanoBabel = typeLow === 'nanobabel'
        const isAirSpyHF  = typeLow === 'airspyhf'
        const isAirSpy    = typeLow === 'airspy' || isAirSpyHF || typeLow.startsWith('airspy/')
        const isFunCube   = typeLow === 'funcubeproplus' || typeLow === 'funcubepro'
        const isRTL       = typeLow === 'rtlsdr' || typeLow.startsWith('rtlsdr/')
        const isSQM       = typeLow.startsWith('sqm')

        const showFreq  = true; //isNanoBabel || isAirSpy || isFunCube || isRTL
        const showGRH   = isNanoBabel || isAirSpy || isFunCube || isRTL
        // Lotek PPM receivers: the only ones whose tuning follows lotek_freq. DigiBabel and
        // CTT receivers are fixed at 434 MHz and SQM is not a radio, so they get no dropdown.
        const showLotekFreq = isNanoBabel || isAirSpy || isFunCube || isRTL
        const grhFixed  = isAirSpy   // AirSpy/AirSpyHF GRH is always on; cannot switch to VAH
        const showGain  = isAirSpy || isFunCube || isRTL  // NanoBabel has no gain control

        const resetBtn = {
            kind: "PushButton", float_position: "top-right",
            static: { icon: "mdi-restore", color: "grey-darken-1", variant: "plain", title: "", output_value: port },
            output: `device_reset/${port}`,
        }

        // Row 1: port[1] port_path[1] type[2] status/sensor[2]
        const innerWidgets = [
            { kind: "Label", cols: 1, static: { label: `${port}`, size: "200%", weight: "700", justify: "left" }, dynamic: { color: `devices/${port}/color` } },
            { kind: "Label", cols: 1, static: { justify: "left" }, dynamic: { label: `devices/${port}/port_path` } },
            { kind: "Label", cols: 2, static: { justify: "left" }, dynamic: { label: `devices/${port}/type` } },
            resetBtn,
        ]

        if (isSQM) {
            innerWidgets.push({ kind: "Stat", cols: 2, static: { value: "SENSOR", zoom: 0.7 } })
            return { kind: "DynamicPanel", cols: 6, static: { card: true, widgets: innerWidgets } }
        }

        innerWidgets.push({
            kind: "Stat", cols: 2,
            static: { zoom: 0.7, high_regexp: "running", high_color: "green-darken-3", low_regexp: "(stopped|error)", low_color: "red-darken-3" },
            dynamic: { value: `devices/${port}/state` },
        })


        // Row 2: freq[2] mode[2] config button[2]
        if (showFreq) {
            innerWidgets.push({
                kind: "Label", cols: 2,
                static: {},
                dynamic: { label: `devices/${port}/frequency` },
            })
        }

        // Over-the-air mode (modulation @ bit rate). Fixed for CTT and Lotek PPM
        // receivers; for DigiBabel it tracks this port's own encoding setting.
        innerWidgets.push({
            kind: "Label", cols: 2,
            static: {},
            dynamic: { label: `devices/${port}/mode` },
        })

        // Config controls (toggles/dropdowns) are collected here and shown in a "Config"
        // pop-up button rather than laid out directly in the device panel.
        const configWidgets = []

        // Standard Lotek PPM frequency. Full width: its region labels are long, and giving
        // it its own row leaves the GRH/VAH and gain controls side by side below it.
        if (showLotekFreq) {
            configWidgets.push({
                kind: "DropdownSelect", cols: 6, title: "Lotek frequency (applies to all PPM receivers)",
                static: { choices: PPM_FREQ_CHOICES, labels: PPM_FREQ_LABELS, color: "white" },
                dynamic: { value: `ppm_freq_sel` },
                output: `dev_freq/${port}`,
            })
        }

        if (isDigiBabel) {
            // Each DigiBabel is configured independently: these toggles read and write
            // this port's own entry in acquisition.json (digibabel.ports.<port>), and a
            // change re-pushes RF parameters to this receiver only.
            configWidgets.push({
                kind: "Toggle", cols: 2, title: "Payload format",
                static: { enabled: true, show_value: true,
                          off_value: DIGIBABEL_PAYLOAD_OFF, on_value: DIGIBABEL_PAYLOAD_ON },
                dynamic: { value: `devices/${port}/digibabel_payload` },
                output: `digibabel_payload/${port}`,
            })
            configWidgets.push({
                kind: "Toggle", cols: 2, title: "Bit rate",
                static: { enabled: true, show_value: true,
                          off_value: DIGIBABEL_BITRATE_25, on_value: DIGIBABEL_BITRATE_100 },
                dynamic: { value: `devices/${port}/digibabel_bitrate` },
                output: `digibabel_bitrate/${port}`,
            })
        }

        if (showGRH) {
            if (isNanoBabel) {
                // NanoBabel has no VAMP pulse-detect plan and no GRH support; show fixed "NB" label
                configWidgets.push({ kind: "Toggle", cols: 2, title: "Pulse detector", static: { value: "NB", enabled: false, show_value: true, on_value: "NB", off_value: "NB" } })
            } else if (grhFixed) {
                configWidgets.push({ kind: "Toggle", cols: 2, title: "Pulse detector", static: { value: "GRH", enabled: false, show_value: true, on_value: "GRH", off_value: "VAH" } })
            } else {
                configWidgets.push({
                    kind: "Toggle", cols: 2, title: "Pulse detector",
                    static: { show_value: true, on_value: "GRH", off_value: "VAH" },
                    dynamic: { value: `devices/${port}/grh` },
                    output: `dev_grh/${port}`,
                })
            }
        }

        if (showGain) {
            let choices, labels, defaultVal
            if (isAirSpyHF) {
                // RF gain in dB: 0 = max sensitivity (no attenuation), -48 = max attenuation.
                choices = ["0","-6","-12","-18","-24","-30","-36","-42","-48"]
                labels  = ["0 dB","-6 dB","-12 dB","-18 dB","-24 dB","-30 dB","-36 dB","-42 dB","-48 dB"]
                defaultVal = String(getAcqParam('airspyhf', 'sensitivity_gain', port) ?? 0)
            } else if (isAirSpy) {
                choices = Array.from({length: 22}, (_, i) => String(i)); labels = choices
                defaultVal = String(getAcqParam('airspy', 'sensitivity_gain', port) ?? 12)
            } else if (isFunCube) {
                choices = ["0","1"]; labels = ["LNA off","LNA on"]; defaultVal = "1"
            } else {
                // RTL-SDR / NanoBabel: gain in dB. hw_setParam multiplies by 10 for rtl_tcp.
                // rtlInfo also reports in dB (gotCmdReply divides rtl_tcp's 0.1 dB units by 10).
                choices = ["0","7.7","14.4","20.7","29.7","38.6","40.2","43.9","49.6"]
                labels  = ["0 dB","7.7 dB","14.4 dB","20.7 dB","29.7 dB","38.6 dB","40.2 dB","43.9 dB","49.6 dB"]
                const rawGain = getAcqParam(isNanoBabel ? 'rtlsdr' : typeLow, 'tuner_gain', port) ?? 29.7
                defaultVal = String(rawGain)
            }
            configWidgets.push({
                kind: "DropdownSelect", cols: 2, title: "Gain",
                static: { choices, labels, value: defaultVal, color: "white" },
                dynamic: { value: `devices/${port}/attn`, enabled: `devices/${port}/gain_enabled` },
                output: `dev_attn/${port}`,
            })
        }

        if (configWidgets.length) {
            innerWidgets.push({
                kind: "PopupButton", cols: 2,
                static: { title: "Config", icon: "cog", color: "grey-darken-1", widgets: configWidgets },
            })
        }

        // Row 3, DigiBabel only: anything the receiver needs a person to do. Normally
        // published as an empty string, which renders as nothing; it only appears when
        // the receiver is waiting on a power cycle or shares its serial number with
        // another one. A full-width label, so it reads as a sentence. It is pushed last,
        // after the Config button: DynamicPanel is a 6-column CSS grid, so a cols:6 child
        // can never share a row with anything. Pushed any earlier it would bump the
        // Config button onto a row of its own, which is how DigiBabel panels ended up
        // taller than the FunCube/AirSpy/RTL ones.
        if (isDigiBabel) {
            innerWidgets.push({
                kind: "Label", cols: 6,
                static: { justify: "left", size: "85%" },
                dynamic: { label: `devices/${port}/digibabel_status`,
                           color: `devices/${port}/digibabel_status_color` },
            })
        }

        return { kind: "DynamicPanel", cols: 6, static: { card: true, widgets: innerWidgets } }
    }

    // Rebuild and publish the per-device panel array; one DynamicPanel card per device
    rebuildDevicePanelWidgets() {
        const widgets = []
        for (const port of Object.keys(HubMan.devs).sort((a, b) => parseInt(a) - parseInt(b))) {
            widgets.push(this.buildDeviceWidgets(port))
        }
        FlexDash.set('device_panel_widgets', widgets)
    }

    // Lotek frequency chosen in one PPM receiver's Config pop-up. The setting is
    // station-wide, not per port: Acquisition.fix_freq() rewrites the `frequency` devParam of
    // every plan, and find_tags is given a single nominal frequency
    // (module_options.find_tags.params[1]), so two PPM receivers cannot sit on different
    // Lotek frequencies. `port` is therefore only used for the log line.
    handle_dev_freq(port, freq) {
        const f = parseFloat(freq)
        if (isNaN(f) || f < 100 || f > 1000) {
            console.log(`Device port ${port}: invalid frequency value ${freq}`)
            return
        }
        // Every PPM receiver's dropdown shows this one value, so clicking the already
        // selected entry on a second receiver must not restart the radios.
        if (f === parseFloat(Acquisition.lotek_freq)) return
        this.setLotekFreq(f, `port ${port}`)
    }

    // Persist the station-wide Lotek frequency to acquisition.json, publish it to the
    // dashboard, and restart the radios and tag finder so they retune. Shared by the
    // per-receiver dropdowns and the cycling button on the main dashboard.
    setLotekFreq(f, why) {
        Acquisition.update({ lotek_freq: f })   // config.js writes acquisition.json + fix_freq
        // Publish now rather than waiting for tagfinder to restart and emit "lotekFreq",
        // so the dropdowns and frequency labels move as soon as the choice is made.
        this.handle_lotekFreq(f.toFixed(3))
        this.devicesLogPush(`Lotek frequency → ${f.toFixed(3)} MHz (set from ${why})`)
        this.matron.emit("lotekFreqChg", f)
        HubMan.resetDevices()
    }

    handle_dev_grh(port, value) {
        const grh = value === "GRH" || value === true || value === 'true' || value === 1
        const modeStr = grh ? "GRH" : "VAH"

        const typeLowG = (HubMan.devs[port]?.attr?.type || '').toLowerCase()

        // Block the VAH switch when the plan has no plugin VAH can load: it exits with code
        // 11 trying to load a Python plugin via VAMP, triggering a re-enumeration loop.
        // Decided from the plan's plugins, NOT from plan.pulseFinder: pulseFinder is what
        // this very handler writes via setPortPlan, so reading it would refuse every switch
        // back to VAH after the first switch to GRH.
        if (!grh) {
            const devType = HubMan.devs[port]?.attr?.type || ''
            const acqPlan = Acquisition.lookup(port, devType)?.plan
            if (acqPlan && !planSupportsVAH(acqPlan)) {
                const libs = (acqPlan.plugins || []).map(pl => pl?.library).filter(Boolean).join(', ')
                FlexDash.set(`devices/${port}/grh`, 'GRH')
                this.devicesLogPush(`Port ${port}: VAH unavailable — plan has only GnuRadio ` +
                                    `plugins (${libs || 'none'})`)
                return
            }
        }

        FlexDash.set(`devices/${port}/grh`, modeStr)
        FlexDash.set(`devices/${port}/gain_enabled`, !(typeLowG === 'funcubepro' && grh))

        this.devicesLogPush(`Port ${port}: switching to ${modeStr}...`)

        // Store per-device override so sensor.js getSensor picks it up on re-init,
        // and persist to acquisition.json so it survives restarts.
        if (!Acquisition.devModeOverrides) Acquisition.devModeOverrides = {}
        Acquisition.devModeOverrides[port] = modeStr
        const devTypeG = HubMan.devs[port]?.attr?.type || ''
        if (devTypeG) Acquisition.setPortPlan(port, devTypeG, { pulseFinder: grh ? 'gnuradio' : null })

        const dev = HubMan.devs[port]
        if (!dev) return

        // Deep clone so the original reference is safe to delete from HubMan.devs
        const devCopy = JSON.parse(JSON.stringify(dev))
        devCopy.attr.radio = modeStr
        devCopy.state = 'init'

        // Mark this removal as intentional so handle_devRemoved doesn't clear the override.
        // Any subsequent unexpected removal (VAH/GRH crash) will clear it, ending crash loops.
        if (!this._intentionalRemove) this._intentionalRemove = new Set()
        this._intentionalRemove.add(port)

        this.matron.emit('devRemoved', devCopy)
        delete HubMan.devs[port]

        // Audio devices share their ALSA handle; RTL-SDR/USB devices also need time for
        // the GnuRadio subprocess to release the USB device before rtl_tcp can open it.
        const isAudioDev  = typeLowG === 'funcubepro' || typeLowG === 'funcubeproplus'
        const isFromGRH   = !grh && (dev.attr?.radio === 'GRH')
        const delay = isAudioDev ? 2000 : (isFromGRH ? 3000 : 500)

        setTimeout(() => {
            HubMan.devs[port] = devCopy
            this.matron.emit('devAdded', devCopy)
            this.devicesLogPush(`Port ${port}: ${modeStr} active`)
        }, delay)
    }

    handle_dev_attn(port, value) {
        const v = String(value)
        FlexDash.set(`devices/${port}/attn`, v)

        const dev = HubMan.devs[port]
        if (!dev) { console.log(`Device port ${port}: not found for gain change`); return }

        const typeLow = (dev.attr?.type || '').toLowerCase()
        const isAirSpyHF = typeLow === 'airspyhf'
        const isAirSpy   = typeLow === 'airspy' || isAirSpyHF || typeLow.startsWith('airspy/')
        const isRTL      = typeLow === 'rtlsdr' || typeLow.startsWith('rtlsdr/')
        const isFunCube  = typeLow === 'funcubeproplus' || typeLow === 'funcubepro'
        const isNanoBabel = typeLow === 'nanobabel'

        let par
        if (isAirSpy)              par = 'sensitivity_gain'
        else if (isRTL || isNanoBabel) par = 'tuner_gain'
        else if (isFunCube)        par = 'lna_gain'

        if (!par) { console.log(`Device port ${port}: no gain param for type ${typeLow}`); return }

        this.matron.emit('requestSetParam', { port, par, val: v })
        Acquisition.updateDevParam(dev.attr.type, par, parseFloat(v))
        Acquisition.setPortPlan(port, dev.attr.type, { devParams: { [par]: parseFloat(v) } })
        this.devicesLogPush(`Port ${port}: ${par} → ${v}`)
    }

    // Reset one device: delete its port-specific acquisition plan, clear in-memory override,
    // and re-initialize the device so the base wildcard plan takes effect immediately.
    handle_device_reset(port) {
        const dev = HubMan.devs[port]
        if (!dev) return
        Acquisition.resetPortPlan(port)
        if (Acquisition.devModeOverrides) delete Acquisition.devModeOverrides[port]
        this.devicesLogPush(`Port ${port}: reset to default acquisition settings`)

        const devCopy = JSON.parse(JSON.stringify(dev))
        devCopy.state = 'init'
        if (!this._intentionalRemove) this._intentionalRemove = new Set()
        this._intentionalRemove.add(port)
        this.matron.emit('devRemoved', devCopy)
        delete HubMan.devs[port]
        setTimeout(() => {
            HubMan.devs[port] = devCopy
            this.matron.emit('devAdded', devCopy)
        }, 500)
    }

    // Reset all devices: delete all port-specific acquisition plans, clear all overrides,
    // and re-initialize every connected device. Triggered via FlexDash output 'config_reset'.
    handle_config_reset() {
        Acquisition.resetAllPortPlans()
        if (Acquisition.devModeOverrides) Acquisition.devModeOverrides = {}
        this.devicesLogPush('All devices: reset to default acquisition settings')

        const devCopies = Object.entries(HubMan.devs).map(([p, dev]) => {
            const copy = JSON.parse(JSON.stringify(dev))
            copy.state = 'init'
            if (!this._intentionalRemove) this._intentionalRemove = new Set()
            this._intentionalRemove.add(p)
            this.matron.emit('devRemoved', copy)
            delete HubMan.devs[p]
            return [p, copy]
        })
        setTimeout(() => {
            for (const [p, copy] of devCopies) {
                HubMan.devs[p] = copy
                this.matron.emit('devAdded', copy)
            }
        }, 1000)
    }

    devicesLogPush(msg) {
        const ts = new Date().toISOString().replace(/.*T/, '').replace(/\..+/, '')
        this.devices_log.push(`${ts} ${msg}`)
        if (this.devices_log.length > 200) this.devices_log.splice(0, this.devices_log.length - 200)
        FlexDash.set('devices_log', this.devices_log.join('\n'))
    }

    getUptime() {
        let uptime = parseInt(Fs.readFileSync("/proc/uptime").toString(), 10)
        if (!(uptime > 0)) uptime = 0
        FlexDash.set('boot_time', Date.now() / 1000 - uptime)
    }
    
    // generate info about a device, called on devAdded
    genDevInfo(dev) {
        var info = {
            port: dev.attr.port,
            port_path: (dev.attr["port_path"] || "--").replace(/\_/g, '.'),
            type: dev.attr.type,
        }
        // switch (dev.attr.type) {
        // case "gps": info.attr = dev.attr.kind; break
        // case "CTT/CornellRcvr": info.attr = "433Mhz"; break
        // case "funcubeProPlus": info.attr = "?Mhz"; break
        // case "funcubePro": info.attr = "?Mhz"; break
        // case "rtlsdr": info.type = dev.attr.prod; info.attr = "?Mhz"; break
        // }
        return info
    }

    handle_rtlInfo(port, info) {
        if (!port) return
        if (info?.tuner_type) FlexDash.set(`devices/${port}/type`, 'rtlsdr/'+info.tuner_type)
        if (info?.tuner_gain != null) FlexDash.set(`devices/${port}/attn`, String(info.tuner_gain))
    }

    handle_airspyInfo(port, info) {
        if (!port) return
        if (info?.tuner_type) FlexDash.set(`devices/${port}/type`, 'airspy/'+info.tuner_type)
        if (info?.sensitivity_gain != null) FlexDash.set(`devices/${port}/attn`, String(info.sensitivity_gain))
    }
    handle_dash_alter_bootCount(obj) {
        if (!obj?.bootCount) return
        const bc = parseInt(obj.bootCount)
        if (bc < 1 || bc > 1000) return
        console.log("Setting bootCount to", bc)
        Machine.bootCount = bc
        FlexDash.set('machineinfo', Machine)
        Fs.writeFileSync("/etc/sensorgnome/bootcount", bc.toString() + '\n')
    }

    // update the number of radios connected on devAdded/Removed
    updateNumRadios() {
        return {
            fsk: Object.values(HubMan.devs).filter(d => d.attr?.radio.startsWith("CTT") || d.attr?.radio == "DigiBabel" || d.attr?.radio == "NanoBabel").length,
            ppm: Object.values(HubMan.devs).filter(d => ["VAH", "GRH"].includes( d.attr?.radio) ).length,
        //    grh: Object.values(HubMan.devs).filter(d => d.attr?.radio == "GRH").length,
            sensors: Object.values(HubMan.devs).filter(d => d.attr?.radio == "none").length,
            all: Object.values(HubMan.devs).filter(d => d.attr?.radio && d.attr?.radio != "none" ).length,
            // bad: radios with invalid port
            bad: Object.keys(HubMan.devs).filter(p => (p < 0 || p > 20) && HubMan.devs[p].attr?.radio).length,
        }
    }

    // update the state of all the radios, triggered by devAdded/Removed and also devState
    handle_devState() {
        setTimeout(() => { // give HubMan a chance to process the devState event first
            const green = "#4CAF50", red = "#F44336", yellow = "#FFC107"
            let color = green, cnt = 0, text = []
            for (const dev of Object.values(HubMan.devs).filter(dev => dev.attr?.radio != "none")) {
                switch (dev.state) {
                case "running":
                    text.push(`port ${dev.attr?.port} is running OK`)
                    break;
                case "init":
                    if (color == green) color = yellow
                    cnt++
                    text.push(`port ${dev.attr?.port} is initializing`)
                    break;
                case "error":
                    color = red
                    cnt++
                    text.push(`port ${dev.attr?.port}: "${dev.msg}"`)
                    break;
                default:
                    if (color == green) color = yellow
                    cnt++
                    text.push(`port ${dev.attr?.port}: ${dev.state}`)
                    break;
                }
                if (dev.attr?.radio < 1 || dev.attr?.radio > 10) {
                    color = red
                    cnt++
                    text.push(`port ${dev.attr?.port}: invalid port, must be in range [1..10]`)
                }
            }
            text = cnt > 0 ? text.join('\n\n') : ''
            const title = cnt>0 ? `${cnt} errors` : '--'
            //console.log("Radio state:", JSON.stringify({ color, enabled: cnt>0, title, text }))
            FlexDash.set('radio_state', { color, enabled: cnt>0, errors: cnt, title, text }) // title doesn't work :-(
            // update per-device state display
            for (const [port, dev] of Object.entries(HubMan.devs)) {
                if (dev.state !== undefined) FlexDash.set(`devices/${port}/state`, dev.state)
            }
        }, 10)
    }
    
    handle_gotGPSFix(fix) { FlexDash.set('gps', fix) } // {lat, lon, alt, time, state, ...}
    handle_chrony(info) { FlexDash.set('chrony', info) } // {rms_error, time_source}
    handle_df(info) { FlexDash.set('df', info) } // {source, fstype, size, used, use%, target}
    handle_sdcardUse(pct) { FlexDash.set('sdcard_use', pct) }
    handle_sysmonitorData({ cpu, temp, memUsedPct, memAvailMB, diskPct }) {
        const now = Date.now()
        if (cpu     != null) { this.ts_sysmon.cpu.avg(now, cpu);      FlexDash.set('system/cpu', cpu) }
        if (temp    != null) { this.ts_sysmon.temp.avg(now, temp);    FlexDash.set('system/temp', temp) }
        if (memUsedPct != null) { this.ts_sysmon.mem.avg(now, memUsedPct); FlexDash.set('system/mem_pct', memUsedPct) }
        if (memAvailMB != null) FlexDash.set('system/mem_avail_mb', memAvailMB)
        if (diskPct != null) { this.ts_sysmon.disk.avg(now, diskPct); FlexDash.set('system/disk', diskPct) }
        this.sysmonShow()
    }
    sysmonShow() {
        const now = Date.now()
        const range = TimeSeries.ranges[this.ts_ix]
        const keys = Object.keys(this.ts_sysmon)
        const labels = ['cpu %', 'temp °C', 'mem %', 'disk %']
        const [times, first] = this.ts_sysmon[keys[0]].get(range, now)
        const data = times.map((t, i) => [Math.floor(t / 1000), first[i]])
        for (let k = 1; k < keys.length; k++) {
            const [, values] = this.ts_sysmon[keys[k]].get(range, now)
            for (let j = 0; j < data.length; j++) data[j].push(values[j])
        }
        FlexDash.set('system/graphs', { data, labels, title: `system (${range})` })
    }
    handle_powerStatus({ underNow, sinceBoot }) {
        FlexDash.set('power/status', {
            value: underNow ? 'Undervoltage' : 'OK',
            info: sinceBoot ? 'Undervoltage has occurred since boot' : '',
        })
    }
    handle_powerGraphs(g) { FlexDash.set('power/graphs', g) }
    handle_powerMitigation(m) {
        FlexDash.set('power/mitigation', { value: m.title, info: m.text })
    }
    handle_setParam(info) { } // FlexDash.set('param', info) } // {param, value, error}
    handle_setParamError(info) { } // FlexDash.set('param', info) } // {param, error}
    handle_devAdded(info) {
        const port = info.attr.port
        this.updateDigibabelPanels()
        FlexDash.set(`devices/${port}`, this.genDevInfo(info))
        FlexDash.set(`devices/${port}/state`, info.state || 'init')
        // Determine actual mode from plan.pulseFinder + per-port override, mirroring getSensor.
        // Cannot rely on info.attr?.radio — hubman stamps rtlsdr/funcubeProPlus as 'GRH' from the
        // filesystem regardless of whether the plan defaults to VAH.
        {
            const portOvr = Acquisition.devModeOverrides?.[port]
            const devTypeFP = info.attr?.type || ''
            const acqPlanFP = Acquisition.lookup(port, devTypeFP)?.plan
            const useGRH_FP = portOvr === 'GRH' || (portOvr !== 'VAH' && acqPlanFP?.pulseFinder === 'gnuradio')
            FlexDash.set(`devices/${port}/grh`, useGRH_FP ? 'GRH' : 'VAH')
        }
        const tDA = (info.attr?.type || '').toLowerCase()
        const devFreq = ['VAH', 'GRH'].includes(info.attr?.radio) && Acquisition.lotek_freq != null
            ? `${Acquisition.lotek_freq} MHz`
            : (tDA === 'ctt/cornellrcvr' || tDA.startsWith('cttv') || tDA.startsWith('digibabel'))
                ? "434 MHz"
                : null
        FlexDash.set(`devices/${port}/frequency`, devFreq)
        // Initialize attn from the plan's default so the gain dropdown shows a selection.
        // Mirrors the defaultVal logic in buildDeviceWidgets; uses original-case type for
        // case-sensitive plan regex matching (e.g. ".*funcubeProPlus").
        {
            const adType = info.attr?.type || ''
            const adTypeLow = adType.toLowerCase()
            const adIsAHF = adTypeLow === 'airspyhf'
            const adIsAS  = adTypeLow === 'airspy' || adIsAHF || adTypeLow.startsWith('airspy/')
            const adIsRTL = adTypeLow === 'rtlsdr' || adTypeLow.startsWith('rtlsdr/')
            const adIsNB  = adTypeLow === 'nanobabel'
            const adIsFC  = adTypeLow === 'funcubeproplus' || adTypeLow === 'funcubepro'
            let initialAttn = null
            if (adIsAHF) {
                initialAttn = String(getAcqParam('airspyhf', 'sensitivity_gain', port) ?? 0)
            } else if (adIsAS) {
                initialAttn = String(getAcqParam('airspy', 'sensitivity_gain', port) ?? 12)
            } else if (adIsRTL || adIsNB) {
                const rawGain = getAcqParam(adIsNB ? 'rtlsdr' : adType, 'tuner_gain', port) ?? 29.7
                initialAttn = String(rawGain)  // dB; hw_setParam multiplies ×10 for rtl_tcp
            } else if (adIsFC) {
                initialAttn = "1"  // LNA on by default
            }
            FlexDash.set(`devices/${port}/attn`, initialAttn)
        }
        if (tDA.startsWith('digibabel')) {
            // A DigiBabel's colour, mode label and config toggles all come from this
            // port's own entry in acquisition.json, so let syncDigiBabelPort set them.
            this.syncDigiBabelPort(port)
        } else {
            FlexDash.set(`devices/${port}/color`, devPortColor(info.attr?.type, devFreq))
            FlexDash.set(`devices/${port}/mode`, devModeLabel(info.attr?.type))
        }

        // Gain available for all devices except funcubePro in GRH mode
        const typeLowDA = (info.attr?.type || '').toLowerCase()
        {
            const portOvr2 = Acquisition.devModeOverrides?.[port]
            const acqPlanGE = Acquisition.lookup(port, info.attr?.type || '')?.plan
            const isGRHMode = portOvr2 === 'GRH' || (portOvr2 !== 'VAH' && acqPlanGE?.pulseFinder === 'gnuradio')
            FlexDash.set(`devices/${port}/gain_enabled`, !(typeLowDA === 'funcubepro' && isGRHMode))
            this.devicesLogPush(`Port ${port}: connected (${info.attr?.type || 'unknown'}, ${isGRHMode ? 'GRH' : 'VAH'})`)
        }
        FlexDash.set(`radios`, this.updateNumRadios())
        this.tsAddDevice(info)
        this.handle_devState()
        if (!this._devHandlers) this._devHandlers = {}
        if (!this._devHandlers[port]) {
            const h = {
                freq:  (v) => this.handle_dev_freq(port, v),
                grh:   (v) => this.handle_dev_grh(port, v),
                attn:  (v) => this.handle_dev_attn(port, v),
                reset: ()  => this.handle_device_reset(port),
                // DigiBabel RF settings are per receiver, so these are per-port too
                dbRate:    (v) => this.handle_dash_digibabel_bitrate(port, v),
                dbPayload: (v) => this.handle_dash_digibabel_payload(port, v),
                // Developer-mode pop-ups on this receiver's message panel: the three
                // "Send command" fields, its send button, and "Set serial number"
                dbCmd:        (v) => this.handle_dash_digibabel_cmd(port, v),
                dbCmdOp:      (v) => this.handle_dash_digibabel_cmd_op(port, v),
                dbCmdPayload: (v) => this.handle_dash_digibabel_cmd_payload(port, v),
                dbCmdSend:    ()  => this.handle_dash_digibabel_cmd_send(port),
                dbSetSerial:  ()  => this.handle_dash_digibabel_set_serial(port),
            }
            this._devHandlers[port] = h
            this.matron.on(`dash_dev_freq/${port}`, h.freq)
            this.matron.on(`dash_dev_grh/${port}`, h.grh)
            this.matron.on(`dash_dev_attn/${port}`, h.attn)
            this.matron.on(`dash_device_reset/${port}`, h.reset)
            this.matron.on(`dash_digibabel_bitrate/${port}`, h.dbRate)
            this.matron.on(`dash_digibabel_payload/${port}`, h.dbPayload)
            this.matron.on(`dash_digibabel_cmd/${port}`, h.dbCmd)
            this.matron.on(`dash_digibabel_cmd_op/${port}`, h.dbCmdOp)
            this.matron.on(`dash_digibabel_cmd_payload/${port}`, h.dbCmdPayload)
            this.matron.on(`dash_digibabel_cmd_send/${port}`, h.dbCmdSend)
            this.matron.on(`dash_digibabel_set_serial/${port}`, h.dbSetSerial)
        }
        this.rebuildDevicePanelWidgets()
    }
    handle_devRemoved(info) {
        const port = info.attr.port
        this.devicesLogPush(`Port ${port}: disconnected`)
        this.updateDigibabelPanels()

        // If this removal is unexpected (not triggered by our toggle cycle), drop the
        // in-memory mode override. NOTE this does not by itself put the device back on its
        // default pipeline: the port-specific plan entry setPortPlan() wrote still carries
        // pulseFinder, and both getSensor and handle_devAdded fall back to it. The
        // plan-incompatible switch this was written to recover from (VAH on a plan whose
        // only plugin is a GnuRadio one) is now refused up front in handle_dev_grh, so this
        // is left as the lighter of the two actions -- reverting the stored plan here would
        // also throw away a deliberate GRH choice every time a dongle is unplugged.
        if (this._intentionalRemove?.has(port)) {
            this._intentionalRemove.delete(port)
        } else if (Acquisition.devModeOverrides?.[port]) {
            this.devicesLogPush(`Port ${port}: unexpected removal — clearing ${Acquisition.devModeOverrides[port]} override`)
            delete Acquisition.devModeOverrides[port]
        }

        // Drop what was known about a DigiBabel on this port; the next one plugged in
        // here reports its own identity and state during init.
        if (this._digibabelStatus) delete this._digibabelStatus[port]
        delete this.digibabel_cmd[port]
        FlexDash.unset(`devices/${port}`)
        FlexDash.set(`radios`, this.updateNumRadios())
        this.tsRemoveDevice(info)
        this.handle_devState()
        if (this._devHandlers?.[port]) {
            this.matron.off(`dash_dev_freq/${port}`, this._devHandlers[port].freq)
            this.matron.off(`dash_dev_grh/${port}`, this._devHandlers[port].grh)
            this.matron.off(`dash_dev_attn/${port}`, this._devHandlers[port].attn)
            this.matron.off(`dash_device_reset/${port}`, this._devHandlers[port].reset)
            this.matron.off(`dash_digibabel_bitrate/${port}`, this._devHandlers[port].dbRate)
            this.matron.off(`dash_digibabel_payload/${port}`, this._devHandlers[port].dbPayload)
            this.matron.off(`dash_digibabel_cmd/${port}`, this._devHandlers[port].dbCmd)
            this.matron.off(`dash_digibabel_cmd_op/${port}`, this._devHandlers[port].dbCmdOp)
            this.matron.off(`dash_digibabel_cmd_payload/${port}`, this._devHandlers[port].dbCmdPayload)
            this.matron.off(`dash_digibabel_cmd_send/${port}`, this._devHandlers[port].dbCmdSend)
            this.matron.off(`dash_digibabel_set_serial/${port}`, this._devHandlers[port].dbSetSerial)
            delete this._devHandlers[port]
        }
        this.rebuildDevicePanelWidgets()
    }
    handle_digibabelRadioVersion(info) {
        // Main version number
        const v = Math.floor(info.version) 
        // Lotek uses letters for sub-versions, so my hack is to just switch decimals .1-.26 to letters
        const l = info.version > v ? String.fromCharCode(96 + (+info.version.toString().split(".")[1])) : ""
        FlexDash.set(`devices/${info.port}/type`, 'DigiBabel-' + v + l)
    }
    // Developer-mode DigiBabel protocol log. digibabel.js only emits these events while
    // Acquisition.developer_mode is set, so there is nothing to gate here. Each frame is
    // filed under the port it travelled over, so a station with several receivers gets one
    // panel per receiver instead of one interleaved stream (see updateDigibabelPanels).
    //
    // Publishing is coalesced: a busy receiver can produce a frame per detection, and each
    // publish re-joins up to DIGIBABEL_MSG_LIMIT lines and pushes the whole string over
    // socket.io. Batching on a short timer keeps that off the hot path while still looking
    // live in the browser. Only the ports that actually saw a frame are republished.
    handle_digibabelMsg(msg) {
        // Detections can arrive many times a second and drown out the control traffic the
        // panel is really there to show, so they can be filtered out.
        if (msg?.isTag && this.digibabel_ignore_tags) return
        const port = String(msg?.port ?? '0')
        const lines = (this.digibabel_msgs[port] ||= [])
        lines.push(msg?.line ?? '')
        if (lines.length > DIGIBABEL_MSG_LIMIT)
            lines.splice(0, lines.length - DIGIBABEL_MSG_LIMIT)
        this.digibabel_msgs_dirty.add(port)
        if (!this.digibabel_msgs_timer) {
            this.digibabel_msgs_timer = setTimeout(() => {
                this.digibabel_msgs_timer = null
                for (const p of this.digibabel_msgs_dirty) this.publishDigibabelMsgs(p)
                this.digibabel_msgs_dirty.clear()
            }, DIGIBABEL_MSG_FLUSH_MS)
        }
    }

    // Publish one receiver's accumulated frame log. Also called when the panels are built,
    // so that a newly created panel binds to a string rather than to nothing.
    publishDigibabelMsgs(port) {
        FlexDash.set(`${DIGIBABEL_MSG_PATH}/${port}`,
            (this.digibabel_msgs[port] || []).join('\n'))
    }

    // Developer-mode view of the DigiBabel config store. Republished whenever the store
    // changes (digibabelStore), when developer mode is switched, and when the acquisition
    // config is (re)broadcast, which is what primes it at startup.
    handle_digibabelStore() { this.publishKnownDevices() }

    // Publish the store exactly as it would be written to disk, pretty-printed. Reached as
    // a bare global, the way digibabel.js reaches it: main.js builds the dashboard before
    // the store, so at dashboard-construction time it genuinely is not there yet.
    publishKnownDevices() {
        const store = typeof DigiBabelStore !== 'undefined' ? DigiBabelStore : null
        // Off, or nothing to show: publish empty rather than leaving the last value in a
        // browser that is still open.
        if (!store || !Acquisition?.developer_mode) {
            FlexDash.set(KNOWN_DEVICES_KEY, "")
            return
        }
        let text
        try {
            text = JSON.stringify(store.snapshot(), null, 2)
        } catch (e) {
            // A developer view is never worth taking the dashboard down for.
            text = `error reading the DigiBabel store: ${e.message}`
        }
        FlexDash.set(KNOWN_DEVICES_KEY, text)
    }

    // Toggle: filter tag detections out of the message panels. A live view filter only —
    // detections are still logged and uploaded as usual, and lines already in a panel are
    // left alone, so this takes effect from the next frame on.
    handle_dash_digibabel_ignore_tags(value) {
        this.digibabel_ignore_tags = !!value
        FlexDash.set('digibabel/ignore_tags', this.digibabel_ignore_tags)
    }

    // Toggle: hide detections that nothing vouches for from the detection log and the
    // tally table. The two families of receiver mean different things by that. An FSK
    // receiver checks the CRC the tag embeds and reports the verdict in the record, so an
    // invalid FSK detection is one that says of itself that it failed. A PPM detection
    // carries nothing that can be checked on its own, so it counts as corroborated only
    // once its tag has been heard often enough to give up its burst interval.
    // A live view filter only -- the detections are still counted, graphed, written to the
    // data files and uploaded. Lines already in the log are left alone, so for the log this
    // takes effect from the next detection on; the tally is redrawn here and then on every
    // refresh, so it reflects the toggle straight away.
    handle_dash_hide_invalid_tags(value) {
        this.hide_invalid_tags = !!value
        FlexDash.set('detections/hide_invalid', this.hide_invalid_tags)
        this.tsTallyShow()
    }

    // ===== DigiBabel serial numbers, per receiver
    // A DigiBabel's serial number is the only thing tying a receiver to the settings the
    // station remembers for it, so whether it actually identifies that receiver is worth
    // showing on its panel. Three ways it can fail to:
    //   factory -- every DBU-1 leaves the factory reporting 0x10B20749 and most never get
    //              a different one, so a receiver still reporting it cannot be told apart
    //              from any other DBU-1
    //   shared  -- another attached receiver reports the same serial, so neither one's
    //              settings can be tracked (digibabelStatusText spells this one out under
    //              the device panel)
    //   unknown -- the receiver has not answered with its serial number yet
    // The factory serial is checked before the clash because two DBU-1s are both at once,
    // and it is the factory serial that explains how they got there.
    digibabelSerialState(port) {
        const st = this._digibabelStatus?.[port]
        if (!st || st.serial == null) return 'unknown'
        if (st.serial === digibabelFactorySerialKey()) return 'factory'
        if (st.conflictPort != null) return 'shared'
        return 'unique'
    }

    // Publish one receiver's serial number for its message panel: the number itself, the
    // colour that says whether it identifies this receiver, and the wording the "Set
    // serial number" pop-up opens with. Published under devices/<port>, so handle_devRemoved
    // takes it away with the receiver.
    publishDigibabelSerial(port) {
        const st = this._digibabelStatus?.[port]
        const state = this.digibabelSerialState(port)
        const unique = state === 'unique'
        FlexDash.set(`devices/${port}/digibabel_serial`, st?.serial ? `0x${st.serial}` : "unknown")
        FlexDash.set(`devices/${port}/digibabel_serial_color`,
            unique ? COLOR_SERIAL_OK : state === 'unknown' ? COLOR_OTHER : COLOR_FSK_XXX)
        // Deliberately shouty while the serial is unique: rewriting it throws away the one
        // thing connecting this receiver to its stored settings, and cannot be undone.
        FlexDash.set(`devices/${port}/digibabel_serial_advice`, unique
            ? "DO NOT CHANGE THE SERIAL NUMBER! IT'S UNIQUE!!!! Unless you know what you're doing."
            : "Click this button to set the serial number.")
        // null leaves the label in the dashboard's own text colour
        FlexDash.set(`devices/${port}/digibabel_serial_advice_color`, unique ? COLOR_FSK_XXX : null)
    }

    // The "Set serial number" pop-up for one receiver: what changing its serial number
    // would mean, the button that does it, and what happened the last time that button
    // was pressed. The wording is bound rather than baked in, because it depends on what
    // the receiver turned out to be (see publishDigibabelSerial).
    digibabelSerialPopup(port) {
        return {
            kind: "PopupButton", cols: 2,
            static: { title: "Set serial number", color: "grey-darken-1", widgets: [
                { kind: "Label", cols: 6,
                  static: { justify: "left", weight: "500", size: "110%" },
                  dynamic: { label: `devices/${port}/digibabel_serial_advice`,
                             color: `devices/${port}/digibabel_serial_advice_color` } },
                { kind: "PushButton", cols: 6,
                  static: { title: "Set serial number", color: "red-darken-2", output_value: port },
                  output: `digibabel_set_serial/${port}` },
                { kind: "Label", cols: 6,
                  static: { justify: "left", size: "90%", color: "grey-darken-1" },
                  dynamic: { label: `devices/${port}/digibabel_serial_result` } },
            ]},
        }
    }

    // The "Send command" pop-up for one receiver: a command code, an operation code, an
    // optional payload, and a button that sends exactly that. A protocol discovery tool --
    // it is how the set-serial-number command's wire format is meant to be captured (see
    // the TODO on setSerialNumber in digibabel.js) -- so it does not restrict what it will
    // send. Both the frame it sends and whatever comes back appear in the log below it;
    // the result line is for what never reaches the wire, like a timeout or a typo.
    digibabelCommandPopup(port) {
        return {
            kind: "PopupButton", cols: 2,
            static: { title: "Send command", color: "grey-darken-1", widgets: [
                { kind: "TextField", cols: 2, title: "Command (1 byte)",
                  static: { align: "left", color: "grey-lighten-3" },
                  dynamic: { text: `devices/${port}/digibabel_cmd` },
                  output: `digibabel_cmd/${port}` },
                { kind: "DropdownSelect", cols: 2, title: "Operation",
                  static: { choices: DIGIBABEL_CMD_OPS, labels: DIGIBABEL_CMD_OP_LABELS,
                            color: "white" },
                  dynamic: { value: `devices/${port}/digibabel_cmd_op` },
                  output: `digibabel_cmd_op/${port}` },
                { kind: "TextField", cols: 2, title: "Payload (optional, up to 10 bytes)",
                  static: { align: "left", color: "grey-lighten-3" },
                  dynamic: { text: `devices/${port}/digibabel_cmd_payload` },
                  output: `digibabel_cmd_payload/${port}` },
                { kind: "PushButton", cols: 6,
                  static: { title: "send", output_value: port },
                  output: `digibabel_cmd_send/${port}` },
                { kind: "Label", cols: 6,
                  static: { justify: "left", size: "90%" },
                  dynamic: { label: `devices/${port}/digibabel_cmd_result` } },
            ]},
        }
    }

    // Start a port's "Send command" fields off empty, and its two result lines too, so
    // every widget on a new card binds to a value rather than to nothing.
    initDigibabelCmd(port) {
        this.digibabel_cmd[port] = { command: "", operation: DIGIBABEL_CMD_OPS[0], payload: "" }
        FlexDash.set(`devices/${port}/digibabel_cmd`, "")
        FlexDash.set(`devices/${port}/digibabel_cmd_op`, DIGIBABEL_CMD_OPS[0])
        FlexDash.set(`devices/${port}/digibabel_cmd_payload`, "")
        FlexDash.set(`devices/${port}/digibabel_cmd_result`, "")
        FlexDash.set(`devices/${port}/digibabel_serial_result`, "")
    }

    // The fields of the "Send command" pop-up. A text field reports what is in it when it
    // loses focus or on Enter, so each of these is remembered here and only the press of
    // "send" sends anything.
    handle_dash_digibabel_cmd(port, v) { this.setDigibabelCmd(port, 'command', v) }
    handle_dash_digibabel_cmd_op(port, v) { this.setDigibabelCmd(port, 'operation', v) }
    handle_dash_digibabel_cmd_payload(port, v) { this.setDigibabelCmd(port, 'payload', v) }

    setDigibabelCmd(port, key, value) {
        if (!this.digibabel_cmd[port]) this.initDigibabelCmd(port)
        this.digibabel_cmd[port][key] = String(value ?? "")
        // Echo it back, so the field shows what is actually held for the next "send"
        const path = { command: 'digibabel_cmd', operation: 'digibabel_cmd_op',
                       payload: 'digibabel_cmd_payload' }[key]
        FlexDash.set(`devices/${port}/${path}`, this.digibabel_cmd[port][key])
    }

    // Hand the command to the receiver on this port. Addressed by port rather than called
    // directly: the dashboard holds no reference to the DigiBabel instances, and only the
    // instance owning that serial port can write to it.
    handle_dash_digibabel_cmd_send(port) {
        const cmd = this.digibabel_cmd[port] || {}
        FlexDash.set(`devices/${port}/digibabel_cmd_result`, "sending...")
        this.matron.emit("digibabelSendCommand", { port, ...cmd })
    }

    handle_dash_digibabel_set_serial(port) {
        FlexDash.set(`devices/${port}/digibabel_serial_result`, "setting...")
        this.matron.emit("digibabelSetSerial", { port })
    }

    // What came of it, published where the pop-up that asked shows it.
    handle_digibabelCmdResult(info) {
        if (info?.port == null) return
        FlexDash.set(`devices/${info.port}/digibabel_cmd_result`, info.text ?? "")
    }

    handle_digibabelSerialResult(info) {
        if (info?.port == null) return
        FlexDash.set(`devices/${info.port}/digibabel_serial_result`, info.text ?? "")
    }

    // Publish the developer-mode message panels: one card per attached DigiBabel, holding
    // the fixed column header and that receiver's own frame log. Also publishes whether
    // there is any DigiBabel at all, so the dashboard can hide the whole thing when it is
    // irrelevant — both answers come off the same set of receivers.
    //
    // Keys off attr.radio rather than attr.type: DigiBabels and NanoBabels share a USB
    // VID:PID and both arrive typed "DigiBabel", and it is lotekprobe that re-stamps the
    // NanoBabels (hence the call from handle_nanobabelIdentified below). Recomputed from
    // scratch on every device change, so it cannot drift out of step with HubMan.
    //
    // cols is 6 because that is the full width of DynamicPanel's internal grid, which is
    // fixed at six columns whatever the enclosing widget is. The per-port card is itself a
    // DynamicPanel rather than a Panel: Panel resolves widget *ids* out of the dashboard
    // config, so it cannot wrap widgets that only exist as objects published from here.
    //
    // Each card carries, above the log: which receiver this is (its serial number), the
    // way out of a serial number that does not identify it, and a way to send it a
    // hand-written command. The last two are pop-ups so that neither sits one stray click
    // away -- both write to the receiver, and one of them permanently.
    updateDigibabelPanels() {
        const ports = Object.keys(HubMan.devs || {})
            .filter(p => HubMan.devs[p]?.attr?.radio === 'DigiBabel')
            .sort((a, b) => parseInt(a) - parseInt(b))
        FlexDash.set('digibabel/exists', ports.length > 0)

        const header = digibabelMsgHeader()
        const widgets = []
        for (const port of ports) {
            // Make sure everything the card binds to exists before the widgets do.
            this.publishDigibabelMsgs(port)
            this.publishDigibabelSerial(port)
            if (!this.digibabel_cmd[port]) this.initDigibabelCmd(port)
            widgets.push({
                kind: "DynamicPanel", cols: 6, title: `Port ${port}`,
                static: { card: true, widgets: [
                    // Which receiver this is. Only the colour says whether that number
                    // can be trusted to identify it; the pop-up beside it says what to do
                    // when it cannot. Zoomed down because a serial number is ten
                    // characters wide in a third of a card.
                    { kind: "Stat", cols: 2, title: "Serial number",
                      static: { zoom: 0.8 },
                      dynamic: { value: `devices/${port}/digibabel_serial`,
                                 color: `devices/${port}/digibabel_serial_color` } },
                    this.digibabelSerialPopup(port),
                    this.digibabelCommandPopup(port),
                    { kind: "TextView", cols: 6,
                      static: { title: "", text: header, autoscroll: false } },
                    { kind: "TextView", cols: 6, static: { title: "" },
                      dynamic: { text: `${DIGIBABEL_MSG_PATH}/${port}` } },
                ]},
            })
        }
        FlexDash.set('digibabel/messages', widgets)
    }

    handle_nanobabelIdentified(info) {
        const port = info.port
        FlexDash.set(`devices/${port}/type`, 'NanoBabel')
        // Follows the station's Lotek frequency: a NanoBabel runs on the rtlsdr plan, which
        // fix_freq() retunes along with every other PPM receiver.
        const nbFreq = parseFloat(Acquisition.lotek_freq)
        const nbFreqStr = (isNaN(nbFreq) ? 166.380 : nbFreq).toFixed(3)
        FlexDash.set(`devices/${port}/frequency`, `${nbFreqStr} MHz`)
        FlexDash.set(`devices/${port}/color`, devPortColor('NanoBabel', nbFreqStr))
        // Probed out of DigiBabel, so the FSK mode label set at devAdded must go
        FlexDash.set(`devices/${port}/mode`, devModeLabel('NanoBabel'))
        // attr.radio is now "NanoBabel" — refresh the radio counter
        FlexDash.set(`radios`, this.updateNumRadios())
        this.updateDigibabelPanels()
        // devAdded ran tsAddDevice before the probe completed, so it created a CTT-style
        // time series (because attr.radio was still "DigiBabel"). Recreate it correctly.
        const dev = HubMan.devs[port]
        if (dev) {
            this.tsRemoveDevice(dev)
            this.tsAddDevice(dev)
        }
        // NanoBabel starts life typed as DigiBabel; reclassification changes the widget layout
        this.rebuildDevicePanelWidgets()
    }
    handle_cttRadioVersion(info) {
        const v = info.version.replace(/\..*/, '')
        FlexDash.set(`devices/${info.port}/type`, 'CTTv' + v)
    }
    handle_portmapFile(txt) { FlexDash.set('portmap_file', txt) }

    portmapRefImage() {
        const m = Machine.machineType.match(/Raspberry Pi (\d+)/)
        const gen = m?.[1]
        if (!['3', '4', '5'].includes(gen)) return null
        return `/rpi${gen}-usb-ports.png`
    }
    handle_dash_update_portmap(portmap) { HubMan.setPortmap(portmap) }
    handle_tagDBInfo(data) { FlexDash.set('tagdb', data) }
    handle_motusUploadResult(data) { FlexDash.set('motus_upload', data) }
    handle_lotekFreq(f) {
        FlexDash.set('lotek_freq', f)
        this.publishLotekFreqSel(f)
        // NanoBabel is a Lotek PPM receiver too -- it runs on the rtlsdr plan, so fix_freq()
        // retunes it -- but its attr.radio is "NanoBabel", so it needs naming here to get
        // its frequency label updated along with the VAH/GRH receivers.
        for (const [port, dev] of Object.entries(HubMan.devs)) {
            if (['VAH', 'GRH', 'NanoBabel'].includes(dev.attr?.radio)) {
                FlexDash.set(`devices/${port}/frequency`, `${f} MHz`)
                FlexDash.set(`devices/${port}/color`, devPortColor(dev.attr?.type, f))
            }
        }
    }

    // Publish the station's Lotek frequency in the exact format PPM_FREQ_CHOICES uses, so
    // each PPM receiver's dropdown opens on the current setting. `f` arrives as a string
    // from tagfinder and as a number from acquisition.json.
    publishLotekFreqSel(f) {
        const n = parseFloat(f)
        FlexDash.set('ppm_freq_sel', isNaN(n) ? null : n.toFixed(3))
    }
    handle_dash_show_pulses(v) {
        FlexDash.set('lotek_show_pulses', v=="on" ? "on" : "off")
        this.show_pulses = v == "on"
    }

    handle_acquisition(config) {
        // update burstfinder config elements
        FlexDash.set('burstfinder',
            Object.fromEntries(Object.entries(config.burstfinder).map((
                [k,v]) => [k, v==true?"on":v==false?"off":v]
        ))
        )
        // sync gnuradio toggle state
        FlexDash.set('gnuradio/enabled', config.gnuradio_enabled)
        // sync the "Disable uploads" toggle in the DANGER ZONE panel. The Toggle widget never
        // moves itself when clicked -- it only follows its value input -- so this publish is
        // what actually positions the switch, both at startup and after every change.
        FlexDash.set('software/disable_uploads', !!config.disable_uploads)
        // sync the "Developer mode" toggle, same reasoning as disable_uploads above
        FlexDash.set('software/developer_mode', !!config.developer_mode)
        // the developer-mode store view is gated on the flag that was just published
        this.publishKnownDevices()
        // sync the Lotek frequency dropdown in each PPM receiver's Config pop-up. Done here
        // as well as in handle_lotekFreq so the dropdowns are populated at startup, before
        // the tag finder has run and reported the frequency it was given.
        this.publishLotekFreqSel(config.lotek_freq)
        // sync the DigiBabel RF settings toggles in the device panels' Config pop-ups
        this.syncDigiBabelAll()
    }

    // ===== DigiBabel RF settings, per receiver
    // Each DigiBabel port has its own { encoding, extended_payload } in acquisition.json
    // under digibabel.ports.<port>, falling back to the station-wide default at the top
    // level. The device panel toggles carry their label text as their value, so the
    // labels are what gets published to and read back from FlexDash.

    // Publish one port's toggle labels, mode label and port colour from its own config.
    syncDigiBabelPort(port) {
        const cfg = Acquisition.digibabelFor(port)
        const type = HubMan.devs[port]?.attr?.type || 'DigiBabel'
        FlexDash.set(`devices/${port}/digibabel_payload`,
            cfg.extended_payload ? DIGIBABEL_PAYLOAD_ON : DIGIBABEL_PAYLOAD_OFF)
        FlexDash.set(`devices/${port}/digibabel_bitrate`,
            cfg.encoding === DIGIBABEL_ENCODING_100 ? DIGIBABEL_BITRATE_100
                                                      : DIGIBABEL_BITRATE_25)
        FlexDash.set(`devices/${port}/mode`, devModeLabel(type, cfg.encoding))
        // Anything needing attention (see digibabelStatusText) wins the colour: what the
        // port is configured for is not what the receiver is running, so colouring it by
        // the configured encoding would be a lie.
        const status = this.digibabelStatusText(port, cfg)
        FlexDash.set(`devices/${port}/digibabel_status`, status ?? "")
        FlexDash.set(`devices/${port}/digibabel_status_color`, status ? COLOR_FSK_XXX : null)
        // DigiBabel is fixed at 434 MHz, so only the encoding moves the colour
        FlexDash.set(`devices/${port}/color`,
            status ? COLOR_FSK_XXX : devPortColor(type, 434, cfg.encoding))
        // Same source (this._digibabelStatus), so the message panel's serial number moves
        // in step with the device panel's status line.
        this.publishDigibabelSerial(port)
    }

    // Refresh every attached DigiBabel; one of them may have changed, or the
    // station-wide default that the others inherit may have.
    syncDigiBabelAll() {
        for (const [port, dev] of Object.entries(HubMan.devs)) {
            if ((dev?.attr?.type || '').toLowerCase().startsWith('digibabel'))
                this.syncDigiBabelPort(port)
        }
    }

    // What digibabel.js has established about one receiver: which one it is, and whether
    // it needs a person to do something. Held here rather than published straight out, so
    // that syncDigiBabelPort stays the single place that decides a DigiBabel port's colour
    // and status line -- an "acquisition" event re-publishes both, and would otherwise
    // paint over them.
    handle_digibabelStatus(info) {
        const port = info?.port
        if (port == null) return
        if (!this._digibabelStatus) this._digibabelStatus = {}
        this._digibabelStatus[port] = info
        this.syncDigiBabelPort(port)
    }

    // The sentence shown under a DigiBabel panel, or null when the receiver has nothing
    // to report. Both cases it covers need a person standing at the receiver, so the
    // wording says what to do rather than what happened.
    digibabelStatusText(port, cfg) {
        const st = this._digibabelStatus?.[port]
        if (!st) return null
        const rate = cfg?.encoding === DIGIBABEL_ENCODING_100 ? DIGIBABEL_BITRATE_100
                                                              : DIGIBABEL_BITRATE_25
        const parts = []
        if (st.powerCyclePending) {
            parts.push(`Unplug this receiver and plug it back in to switch it to ${rate}`)
        }
        if (st.conflictPort != null) {
            // Two receivers reporting one serial number cannot be told apart, so neither
            // one's settings can be remembered until one of them is given a new serial.
            parts.push(`Serial number ${st.serial} is shared with port ${st.conflictPort}, ` +
                       `so this receiver's settings cannot be tracked`)
        }
        return parts.length > 0 ? parts.join('. ') + '.' : null
    }

    handle_dash_digibabel_bitrate(port, v) {
        const lotek = v === DIGIBABEL_BITRATE_100 || v === DIGIBABEL_ENCODING_100 || v === true
        this.updateDigiBabelConfig(port, 'encoding',
            lotek ? DIGIBABEL_ENCODING_100 : DIGIBABEL_ENCODING_25)
    }

    handle_dash_digibabel_payload(port, v) {
        const on = v === DIGIBABEL_PAYLOAD_ON || v === true || v === "on" || v === "true"
        this.updateDigiBabelConfig(port, 'extended_payload', on)
    }

    updateDigiBabelConfig(port, key, value) {
        console.log(`Dashboard: setting digibabel port ${port} ${key} to ${value}`)
        // Persists to acquisition.json and re-emits "acquisition"; only the DigiBabel on
        // this port sees a change for itself and re-applies its RF parameters.
        Acquisition.setDigibabelPort(port, { [key]: value })
        // Re-publish even if nothing changed, so the toggle snaps back to the real state
        this.syncDigiBabelPort(port)
    }

    handle_dash_gnuradio_enabled(enabled) {
        Acquisition.update({ gnuradio_enabled: enabled })
        this.matron.emit("gnuradioEnabled", enabled)
        HubMan.resetDevices()
    }
    handle_dash_burstfinder_method(v) {
        if (v === 'burstfinder') this.updateBFConfig("method", v)
    }
    handle_dash_burstfinder_filter_file(v) { this.updateBFConfig("filter_file", v=="on") }
    handle_dash_burstfinder_filter_ui(v) { this.updateBFConfig("filter_ui", v=="on") }
    updateBFConfig(key, value) {
        const burstfinder = { ...Acquisition.burstfinder, [key]: value }
        Acquisition.update({ burstfinder })
    }

    // ===== Network / Internet

    // events from WifiMan, propagate to the UI
    handle_netInet(status) { FlexDash.set('net_inet_status', status) }
    handle_netMotus(status) { FlexDash.set('net_motus_status', status) }
    handle_netDefaultRoute(state) { FlexDash.set('net_default_route', state || "none") }
    handle_netDefaultGw(state) { FlexDash.set('net_default_gw', state) }
    handle_netDNS(state) { FlexDash.set('net_dns', state) }
    handle_netHotspotState(state) { FlexDash.set('net_hotspot_state', state || "??") }
    handle_netWifiState(state) {
        FlexDash.set('net_wifi_state', state || "??")
        FlexDash.set('net_wifi_enabled', state != "INACTIVE" ? "ON" : "OFF")
    }
    handle_netWifiConfig(config) {
        config = Object.fromEntries(['country','ssid','passphrase'].map(k=>[k,config[k]]))
        config.passphrase = "********"
        FlexDash.set('net_wifi_config', config)
    }
    handle_netCellState(state) {
        FlexDash.set('cellular/state', state || "??")
        FlexDash.set('cellular/enabled', (state === 'disabled' || state === 'no-modem') ? 'OFF' : 'ON')
    }
    handle_netCellReason(reason) { FlexDash.set('cellular/reason', reason || "") }
    handle_netScanStatus(status) { 
		status = typeof status === "object" ? status : typeof status === "string" ? [status,""] : ["",""]
		FlexDash.set('cellular/scan_status', status[0] || "")
		FlexDash.set('cellular/scan_status_detailed', status[1] || "")
	}
    handle_netCellCarrier(carrier) { FlexDash.set('cellular/carrier', carrier || "Any") }
    handle_netCellCarriers(carriers) { 
		FlexDash.set('cellular/carriers_data', carriers || []) 
		FlexDash.set('cellular/carriers_columns', ["Carrier Code", "Carrier Name", "Technology", "Availability"]) 
	}
    handle_netCellConfig(data) {
        FlexDash.set('cellular/config', data || {})
        FlexDash.set('cellular/config_labels', Object.keys(data||{}))
    }
    handle_netCellInfo(info) {
        FlexDash.set('cellular/info', info || {})
        FlexDash.set('cellular/info_labels', Object.keys(info||{}))
    }
    
    // events from the dashboard, change wifi/hotspot/cell state or settings
    handle_dash_enable_wifi(state) { WifiMan.enableWifi(state == "ON").then(() => {}) }
    handle_dash_enable_hotspot(state) { WifiMan.enableHotspot(state == "ON") }
    handle_dash_config_wifi(config) { WifiMan.setWifiConfig(config).then(() => {}) }
    handle_dash_config_cell(config) { CellMan.setCellConfig(config) }
    handle_dash_enable_cell(state) { CellMan.enableCellular(state === 'ON') }
    handle_dash_scan_carriers() { CellMan.scanCarriers() }
    handle_dash_scan_carriers_enable(enabled) { FlexDash.set('scan_carriers/enable',enabled) }
    handle_dash_cellular_priority(prio) {
        CellMan.setCellPriority(prio)
        setTimeout(()=>CellMan.getCellPriority().then(prio => FlexDash.set('cellular/priority', prio)), 5000)
    }
    handle_dash_cell_debug() {
        CellMan.getCellDebug().then(dbg => FlexDash.set('cellular/debug', dbg))
    }
    handle_dash_cell_scan() {
        FlexDash.set('cellular/debug', "Scan takes 10-20 seconds...")
        CellMan.getCellScan().then(dbg => FlexDash.set('cellular/debug', dbg))
    }
    // Seen-IMSI reference table (populated from check-modem.sh log)
    handle_netCellSeenImsi(rows) {
        FlexDash.set('cellular/telecom/header', ["MCC", "MNC", "Operator", "Region", "Rejected"])
        FlexDash.set('cellular/telecom/data', rows || [])
    }
    // Bad-IMSI table (currently blocked prefixes)
    handle_netCellBadImsi(rows) {
        FlexDash.set('cellular/bad_imsi/header', ["MCC", "MNC", "Operator", "Region"])
        FlexDash.set('cellular/bad_imsi/data', rows || [])
    }
    // User edits the blocked list from the UI; expects array of 5-6 digit prefix strings
    handle_dash_cell_bad_imsi(data) {
        if (!Array.isArray(data)) return
        CellMan.setCellConfig({ 'bad-imsi-prefixes': data })
    }
    handle_netCellSignal(s) {
        FlexDash.set('cellular/signal/dbm',     s?.dbm ?? null)
        FlexDash.set('cellular/signal/label',   s ? `${s.dbm} dBm (${s.rat})` : '—')
        FlexDash.set('cellular/signal/color',   signalColor(s?.dbm, -120, -50))
        FlexDash.set('cellular/signal/quality', signalQuality(s?.dbm, -105, -85))
    }
    handle_netWifiSignal(s) {
        FlexDash.set('net_wifi_signal/dbm',     s?.dbm ?? null)
        FlexDash.set('net_wifi_signal/label',   s ? `${s.dbm} dBm` : '—')
        FlexDash.set('net_wifi_signal/color',   signalColor(s?.dbm, -90, -30))
        FlexDash.set('net_wifi_signal/quality', signalQuality(s?.dbm, -75, -55))
    }
    handle_netWifiIP(ip) { FlexDash.set('net_ip', ip || '—') }
    handle_netWifiNetworks(rows) {
        rows = rows || []
        this.wifi_networks_rows = rows
        const connected = rows.find(r => r[2] === 'Connected')
        const labels = ['No network', ...rows.map(r => `${r[0]} (${r[1]} dBm)`)]
        FlexDash.set('wifi/available', labels)
        FlexDash.set('wifi/ssid', connected ? connected[0] : 'No network')
        FlexDash.set('wifi/networks/data', rows)
        if (this.wifi_connecting) {
            this.wifi_connecting = false
            if (!connected || connected[0] !== this.wifi_connect_ssid) {
                FlexDash.set('wifi/connect/enabled', true) // connection failed, re-enable
            }
        }
    }
    handle_dash_wifi_connect_ssid(label) {
        if (!label || label === 'No network') {
            FlexDash.set('wifi/connect/enabled', false)
            return
        }
        const row = (this.wifi_networks_rows || []).find(r => `${r[0]} (${r[1]} dBm)` === label)
        this.wifi_connect_ssid = row ? row[0] : label
        this.wifi_connect_password = ''
        FlexDash.set('wifi/ssid', this.wifi_connect_ssid)
        FlexDash.set('wifi/password', '[SET WIFI PASSWORD HERE]')
        FlexDash.set('wifi/connect/enabled', true)
    }
    handle_dash_wifi_connect_password(password) {
        this.wifi_connect_password = password
    }
    handle_dash_wifi_connect() {
        if (!this.wifi_connect_ssid) return
        WifiMan.setWifiConfig({ ssid: this.wifi_connect_ssid, passphrase: this.wifi_connect_password || '' }).then(() => {})
        FlexDash.set('wifi/ssid', this.wifi_connect_ssid)
        FlexDash.set('wifi/password', '********')
        FlexDash.set('wifi/connect/enabled', false)
        this.wifi_connecting = true
        setTimeout(() => WifiMan.scanWifiNetworks(), 12000)
    }
    handle_netCellICCID(iccid) { FlexDash.set('cellular/iccid', iccid || '') }
    handle_dash_cellular_iccid_show() { CellMan.fetchAndRevealICCID() }
    handle_netWifiScanEnabled(enabled) { FlexDash.set('wifi/networks/scan_enabled', enabled) }
    handle_dash_wifi_networks_scan() { WifiMan.scanWifiNetworks() }

    // upload info
    handle_motusRecv(info) {
        const dash = {
            project_id: info.project || "UNSET",
            deployment_status: info.status || "UNKNOWN",
            station_name: info.deployment,
            project_color: info.project ? "green" : "red",
            status_color: info.status == "active" ? "green" : "red",
        }
        FlexDash.set('motus_recv', dash)
    }



    ////////////////////////
    // ENPI

    handle_enpi_status(status) {FlexDash.set('enpi/status', status || "??")}
    handle_enpi_sample_rate(sample_rate) {FlexDash.set('enpi/sample_rate', sample_rate || "??")}
    handle_enpi_sample_schedule(sample_schedule) {FlexDash.set('enpi/sample_schedule', sample_schedule || "??")}
    handle_enpi_aws_bucket_name(bucket_name) {FlexDash.set('enpi/aws/bucket_name', bucket_name || "??")}
    handle_enpi_aws_status(status) {FlexDash.set('enpi/aws/status', status || "??")}
    handle_enpi_upload_status(status) {FlexDash.set('enpi/upload/status', status || "??")}
    handle_enpi_upload_log(text) {FlexDash.set('enpi/upload/log', text || "??")}
    handle_enpi_upload_gotData(data) {FlexDash.set('enpi/upload/info', data?.[1] || {})}
    
    handle_enpi_version(text) {FlexDash.set('enpi/version', text || "??")}
    handle_enpi_update_log(text) {FlexDash.set('enpi/update/log', text || "??")}
    handle_enpi_provisioning_status(status) { FlexDash.set('enpi/provisioning/status', status || "??") }
    // Aggregate enpi lifecycle state: active | pending | error | no-dev | off. "active" means
    // a sensor has actually answered, so the station is collecting and uploading data.
    handle_enpi_state(state) { FlexDash.set('enpi/state', state || "pending") }
    // Per-sensor lifecycle state, same vocabulary as enpi/state.
    handle_enpi_sensor_state(sensor, state) { FlexDash.set(`enpi/${sensor}/state`, state || "pending") }
    handle_enpi_provisioning_info(info) { FlexDash.set('enpi/provisioning/info', info || {}) }
    handle_dash_enpi_update() {Enpi.updateSoftware()}

    handle_dash_enpi_toggle(toggle) {Enpi.set('toggle',toggle)}
    handle_dash_enpi_sample_rate(sample_rate) {Enpi.set('sample_rate',sample_rate)}
    handle_dash_enpi_sample_schedule(sample_schedule) {Enpi.set('sample_schedule',sample_schedule)}
    handle_dash_enpi_provision(config) {Enpi.provision()}
    handle_dash_enpi_download(download) {Enpi.set('download',download)}
    handle_dash_enpi_force_upload(force) {Enpi.set('upload/force', force)}

    // Light level and air quality sensors
    handle_enpi_air_status(status) { FlexDash.set('enpi/air/status', status || "??") }
    handle_enpi_air_toggle(value) { FlexDash.set('enpi/air/toggle', value) }
    handle_enpi_light_status(status) { FlexDash.set('enpi/light/status', status || "??") }
    handle_enpi_light_toggle(value) { FlexDash.set('enpi/light/toggle', value) }

    handle_dash_enpi_air_toggle(toggle) { Enpi.set('air/toggle',toggle) }
    handle_dash_enpi_light_toggle(toggle) { Enpi.set('light/toggle',toggle) }

    
    // Lazy-init TimeSeries for an enpi sensor on first data; call ts_enpi_setup once.
    _enpiEnsureSensor(sensor) {
        if (this.enpi?.[sensor]?.ts) return
        if (!this.enpi) this.enpi = {}
        const schemas = {
            light: ['readings', 'light_level', 'temp'],
            air:   ['readings', 'temp', 'pressure', 'humidity', 'pm1', 'pm2_5', 'pm10'],
        }
        this.enpi[sensor] = {
            ts: Object.fromEntries(
                (schemas[sensor] || []).map(dtype => [dtype, new TimeSeries(ts_dir, `enpi-${sensor}-${dtype}`)])
            )
        }
        if (!this.enpi_setup_done) {
            this.enpi_setup_done = true
            this.ts_enpi_setup()
        }
    }

    // process data from air quality sensor
    handle_enpi_air_gotData(data) {
        // ts,temp,pressure,humidity,pm1,pm2.5,pm10, pc0.3, pc0.5,pc1,pc2.5,pc5,pc10
        try {
            const f = typeof data === "string" ? data.split(',') : data
            if (f.length != 13) return
            this._enpiEnsureSensor('air')
            const time = Math.round(parseFloat(f[0])*1000)
            const temp = parseFloat(f[1])
            const pressure = parseFloat(f[2]) / 10 // hpa to kpa
            const humidity = parseFloat(f[3])
            const pm1 = parseInt(f[4])
            const pm2_5 = parseInt(f[5])
            const pm10 = parseInt(f[6])
            if (this.enpi?.air?.ts?.readings) this.enpi.air.ts.readings.add(time, 1)
            if (this.enpi?.air?.ts?.temp) this.enpi.air.ts.temp.avg(time, temp)
            if (this.enpi?.air?.ts?.pressure) this.enpi.air.ts.pressure.avg(time, pressure)
            if (this.enpi?.air?.ts?.humidity) this.enpi.air.ts.humidity.avg(time, humidity)
            if (this.enpi?.air?.ts?.pm1) this.enpi.air.ts.pm1.avg(time, pm1)
            if (this.enpi?.air?.ts?.pm2_5) this.enpi.air.ts.pm2_5.avg(time, pm2_5)
            if (this.enpi?.air?.ts?.pm10) this.enpi.air.ts.pm10.avg(time, pm10)
        } catch (e) {
            console.warn("enpi: handle_enpi_air_gotData", e)
        }
    }
    // process data from light level sensor
    handle_enpi_light_gotData(data) {
        // ts,light_level,frequency,count,duration,temp
        try {
            const f = typeof data === "string" ? data.split(',') : data
            if (f.length != 6) return
            this._enpiEnsureSensor('light')
            const time = Math.round(parseFloat(f[0])*1000)
            const light_level = parseFloat(f[1])
            const temp = parseFloat(f[5])
            if (this.enpi?.light?.ts?.readings) this.enpi.light.ts.readings.add(time, 1)
            if (this.enpi?.light?.ts?.light_level) this.enpi.light.ts.light_level.avg(time, light_level)
            if (this.enpi?.light?.ts?.temp) this.enpi.light.ts.temp.avg(time, temp)
        } catch (e) {
            console.warn("handle_enpi_light_gotData", e)
        }
    }
    
    ts_enpi_setup() {
        setInterval(() => this.ts_enpi_save(), 60000)
        this.enpi_ts_ix = 2 // Day
        this.handle_dash_enpi_detection_range(TimeSeries.ranges[this.enpi_ts_ix])
    }

    handle_dash_enpi_detection_range(range) {
        try {
            const ix = TimeSeries.ranges.indexOf(range)
            if (ix < 0) { console.log("handle_dash_enpi_detection_range: bad range", range); return }
            this.enpi_ts_ix = ix
            this.ts_enpi_refresh()
            if (this.enpiRefreshInterval) clearInterval(this.enpiRefreshInterval)
            this.enpiRefreshInterval = setInterval(() => this.ts_enpi_refresh(), TimeSeries.intervals[ix])
        } catch (e) {
            console.warn("ts_enpi_refresh", e)
        }
    }

    ts_enpi_show( sensor, combinedData ) {
        
        // assemble the set of time-series to show
        const tsSet = []
        const labels = []

        for (const dtype in this.enpi?.[sensor]?.ts) {
            tsSet.push(this?.enpi?.[sensor]?.ts[dtype])
            labels.push(`${dtype}`)
        }
        if (tsSet.length == 0) {
            FlexDash.set(`enpi/${sensor}/detections`, { data: [], labels })
            return
        }
        const now = Date.now()
        const range = TimeSeries.ranges[this.enpi_ts_ix]
        //console.log("enpi: tsSet:", JSON.stringify(tsSet))
        const [times, values] = tsSet[0].get(range, now)
        //console.log("enpi: Got:", values)
        const interval = TimeSeries.intervals[this.enpi_ts_ix]
        console.log("enpi: this.enpi_ts_ix=", this.enpi_ts_ix)
        const fct = v => v// == null ? null : v * 3600*1000 / interval
        const data = times.map((t, i) => [Math.floor(t/1000), fct(values[i])])
        for (let i = 1; i < tsSet.length; i++) {
            const [times, values] = tsSet[i].get(range, now)
            if (times.length != data.length) throw new Error("tsShow: times length mismatch")
            if (Math.floor(times[0]/1000) != data[0][0]) throw new Error("tsShow: data start mismatch")
            for (let j=0; j<data.length; j++) data[j].push(fct(values[j]))
        }
        var pmData = times.map((t, i) => [Math.floor(t/1000)])
        var pmLabels = []
        if (!combinedData.temp)
            combinedData.temp = {
                data: times.map((t, i) => [Math.floor(t/1000)]),
                labels: [],
                title: `Temperature (${range})`
            }
        if (!combinedData.readings)
            combinedData.readings = {
                data: times.map((t, i) => [Math.floor(t/1000)]),
                labels: [],
                title: `Readings (${range})`
            }
        for (const dtype in this.enpi?.[sensor]?.ts) {
            const dtypeData = this?.enpi?.[sensor]?.ts[dtype].data[range]
            if (dtype.startsWith("pm")) {
                // Plot particulates together
                pmData.map( (d,i) => d.push(dtypeData[i]) )
                pmLabels.push(dtype)
            } else if (dtype.startsWith("temp") || dtype == "readings") {
                // Plot temperature together
                combinedData[dtype].data.map( (d,i) => d.push(dtypeData[i]) )
                combinedData[dtype].labels.push(sensor)
            } else {
                var dtypeTimedData = times.map((t, i) => [Math.floor(t/1000), fct(dtypeData[i])])
                var dtypeLabels = [dtype]
                var dtypeTitle = dtype + " (" + range + ")"
                FlexDash.set(`enpi/${sensor}/${dtype}`, { data: dtypeTimedData, labels: dtypeLabels, title: dtypeTitle})
            }
        }
        if (pmLabels.length > 0) 
            FlexDash.set(`enpi/${sensor}/pm`, { data: pmData, labels: pmLabels, title: `Particulates (${range})`})
        
        if (combinedData.temp.labels.length > 0) 
            FlexDash.set(`enpi/temp`, combinedData.temp)
        if (combinedData.temp.labels.length > 0) 
            FlexDash.set(`enpi/readings`, combinedData.readings)
        


        const title = sensor + " (" + range + ")" // can't set dynamic title :-(
        FlexDash.set(`enpi/${sensor}/detections`, { data, labels, title })
        // console.log(`enpi: ts_enpi_show: ${sensor} ${now} ${data.length} points, labels=${labels}`)
        // console.log('enpi: ',JSON.stringify(data))
        return combinedData
    }

    // save all the environmental sensor time-series to file
    ts_enpi_save() {
        try {
            for (const sensor in this.enpi) {
                const ts = this.enpi[sensor]?.ts
                for (const dtype in ts) {
                    ts[dtype].save() // only does something if it's dirty
                }
            }
        } catch (e) {
            console.warn("tsRefresh", e)
        }
    }

    ts_enpi_refresh() {
        
        try {
            // catch up all the graphs
            const now = Date.now()
            var combinedData = {temp: false, readings: false}
            for (const sensor in this.enpi) {
                const ts = this.enpi?.[sensor]?.ts || {}
                for (const dtype in ts) {
                    const fill = dtype == "readings" ? 0 : null
                    ts[dtype].append(now, fill, undefined)
                }
                combinedData = this.ts_enpi_show(sensor, combinedData)
            }
        } catch (e) {
            console.warn("tsRefresh", e)
        }
    }






    // ===== Pulses and tag time-series

    // generate a filename for a device's time-series
    tsFilename(dev) {
        let prefix
        switch (dev.attr.radio) {
        case "CTT/Cornell": prefix = "ctt"; break
        case "DigiBabel": prefix = "ctt"; break
        case "NanoBabel": prefix = "lotek"; break
        case "VAH": prefix = "lotek"; break
        case "GNU": prefix = "lotek"; break
        default: return null
        }
        return `${prefix}-${dev.attr.port}`
    }

    // device got added, init the time-series for it
    tsAddDevice(dev) {
        const port = dev.attr.port
        if (dev.attr.type == "CTT/CornellRcvr" || dev.attr.radio == "DigiBabel") {
            // CTT devices only produce tag detections
            this.ts[port] = {
                tags: new TimeSeries(ts_dir, "ctt-tags-"+dev.attr.port),
                unique_tags: new TimeSeries(ts_dir, "ctt-unique_tags-"+dev.attr.port),
                validated_tags: new TimeSeries(ts_dir, "ctt-validated_tags-"+dev.attr.port),
                unique_validated_tags: new TimeSeries(ts_dir, "ctt-unique_validated_tags-"+dev.attr.port),
            }
        } else if (dev.attr.type == "funcubeProPlus" || dev.attr.type == "funcubePro" || dev.attr.type == "rtlsdr" || dev.attr.type == "airspy" || dev.attr.type == "airspyhf" || dev.attr.type == "NanoBabel") {
            // Lotek devices produce tag detections, pulses and noise figures
            this.ts[port] = {
                tags: new TimeSeries(ts_dir, "lotek-tags-"+dev.attr.port),
                pulses: new TimeSeries(ts_dir, "lotek-pulses-"+dev.attr.port),
                noise: new TimeSeries(ts_dir, "lotek-noise-"+dev.attr.port),
                snr: new TimeSeries(ts_dir, "lotek-snr-"+dev.attr.port),
                rate: new TimeSeries(ts_dir, "lotek-rate-"+dev.attr.port),
                unique_tags: new TimeSeries(ts_dir, "lotek-unique_tags-"+dev.attr.port),
            }
        }
        this.portMeta[port] = { type: dev.attr.type || '' }
        console.log("tsAddDevice", dev.attr.port, port)
    }

    tsRemoveDevice(dev) {
        if (!this.ts[dev.attr.port]) return
        for (const ts of Object.values(this.ts[dev.attr.port])) ts.close()
        delete this.ts[dev.attr.port]
    }

    // process a tag detection from a device
    tsGotTag(tag) {
        // T3,1681004846.412,0FE36400,-96,v2
        // L6,1681004878.702,TestTags#1.1@166.38:25.1,3.809,0.011,-25.5,1.18,-54.4,1,3,0.0005,4.96e-05,166.38
        try {
            const f = tag.split(',')
            if (f.length < 2) return
            const mm = f[0].match(/^([A-z])(\d+)/)
            if (!mm) return
            const port = mm[2]
            const time = Math.round(parseFloat(f[1])*1000)
            const tagId = f[2] || ''
            // Which family of receiver this came from. find_tags and burstfinder both
            // report PPM tags as "L<port>,...", CTT/DigiBabel report FSK tags as "T...",
            // and the two mean different things by an invalid detection.
            const lotek = tag.startsWith('L')
            if (this.ts[port]?.tags) this.ts[port].tags.add(time, 1)
            // detections whose embedded CRC-8 the receiver checked and found good
            if (this.ts[port]?.validated_tags && this.detectionIsValidated(tag))
                this.ts[port].validated_tags.add(time, 1)
            // track unique tag IDs per port per time-series interval for the unique_tags plots
            if (tagId) {
                if (this.ts[port]?.unique_tags)
                    this.tsCountUnique(this.ts[port].unique_tags, this.uniqueTagBuckets,
                        port, time, tagId)
                if (this.ts[port]?.unique_validated_tags && this.detectionIsValidated(tag))
                    this.tsCountUnique(this.ts[port].unique_validated_tags,
                        this.uniqueValidatedTagBuckets, port, time, tagId)
            }
            // track how often each PPM tag is heard, which is what yields its burst
            // interval; do this before buffering so the tally and the log, which both ask
            // for the interval afterwards, see this detection's contribution to it
            if (tagId && lotek) this.ppmGotTag(tagId, time)
            // buffer raw detections for the tally table and the per-tag plot
            if (tagId) this.tagBuffer.push({
                time, port, tagId, lotek,
                invalid: !lotek && this.detectionIsInvalid(tag),
            })
            // we already record noise and snr for the pulses, so don't do it again
            // if (this.ts[port]?.noise && f.length >= 8) {
            //     const noise = parseFloat(f[7])
            //     this.ts[port].noise.avg(time, noise)
            // }
            // if (this.ts[port]?.snr && f.length >= 8) {
            //     const snr = parseFloat(f[5]) - parseFloat(f[7])
            //     this.ts[port].snr.avg(time, snr)
            // }
        } catch (e) {
            console.warn("tsGotTag", e)
        }
    }

    // Record how many distinct tag IDs a port saw within each time-series interval, keeping
    // the running maximum for the interval. `buckets` is a per-port store of {bucket, tags}
    // -- one entry per range -- held separately from the series so that each unique-count
    // plot only ever counts the IDs fed to its own store.
    tsCountUnique(series, buckets, port, time, tagId) {
        if (!buckets[port]) buckets[port] = []
        const rangeValues = TimeSeries.ranges.map((_, i) => {
            const bucket = Math.floor(time / TimeSeries.intervals[i])
            if (!buckets[port][i] || buckets[port][i].bucket !== bucket) {
                buckets[port][i] = { bucket, tags: new Set() }
            }
            buckets[port][i].tags.add(tagId)
            return buckets[port][i].tags.size
        })
        series.max_ranges(time, rangeValues)
    }

    // ===== PPM burst intervals
    // A PPM (Lotek) coded tag repeats its burst at a fixed interval, and that interval is
    // the only thing about a PPM detection the station can check for itself: hear the same
    // manufacturer ID at a spacing that holds up and the detection is corroborated; hear
    // it once and it may as well have been noise. find_tags already knows the interval for
    // tags in the tag database and writes it into the ID it reports (proj#id@freq:interval),
    // but burstfinder reports a bare manufacturer ID, so for those it has to be measured.

    // Fold a PPM detection into what is known about its tag. Two detections closer together
    // than PpmInterval.MIN_GAP_MS are one burst heard twice -- on a second port, or reported twice --
    // and the later one is dropped so it cannot pass as an implausibly short interval. An
    // interval once worked out is kept even if the tag then goes quiet, because it is a
    // property of the tag rather than of how well it is being heard at the moment.
    ppmGotTag(tagId, time) {
        let e = this.ppmTags[tagId]
        if (!e) e = this.ppmTags[tagId] = { times: [], interval: null, last: 0 }
        if (time > e.last) e.last = time
        // insert in time order: detections from different ports can arrive slightly out of it
        let i = e.times.length
        while (i > 0 && e.times[i-1] > time) i--
        if ((i > 0 && time - e.times[i-1] < PpmInterval.MIN_GAP_MS) ||
            (i < e.times.length && e.times[i] - time < PpmInterval.MIN_GAP_MS)) return
        e.times.splice(i, 0, time)
        // only recent detections say anything about the interval, and a tag heard steadily
        // would otherwise accumulate times without limit
        const cutoff = e.last - PpmInterval.WINDOW_MS
        while (e.times.length && e.times[0] < cutoff) e.times.shift()
        const interval = PpmInterval.estimateBurstInterval(e.times)
        if (interval !== null) e.interval = interval
    }

    // The burst interval to label a PPM tag with, as the string to display, or null if it
    // has none yet. An ID that find_tags matched against the tag database already ends in
    // the interval the database holds, which is better than anything measurable here, so
    // that one wins.
    ppmInterval(tagId) {
        const known = tagId.match(/:(\d+(?:\.\d+)?)$/)
        if (known) return known[1]
        const interval = this.ppmTags[tagId]?.interval
        return interval == null ? null : interval.toFixed(1)
    }

    // How a PPM tag is named in the tally and the per-tag plot: its manufacturer ID and,
    // once there is one, its burst interval. A find_tags ID spells the interval out already
    // as part of its own shape, so it is left as it is rather than carrying it twice.
    ppmLabel(tagId) {
        const interval = this.ppmInterval(tagId)
        if (interval === null) return tagId
        if (tagId.endsWith(':' + interval)) return tagId
        return `${tagId} @ ${interval}`
    }

    // Whether nothing yet corroborates detections of this PPM tag.
    ppmIsInvalid(tagId) {
        return this.ppmInterval(tagId) === null
    }

    // Publish the per-tag plot: one series per tag the station can stand behind, counted
    // across all ports into the same bins and the same detections-per-hour units the other
    // detection plots use. Both receiver families share the one stream, each tag named the
    // way the tally names it -- a PPM tag by its manufacturer ID and burst interval, an FSK
    // tag by its ID alone. Series are kept by that label rather than by ID, so a PPM
    // manufacturer ID that happens to read like an FSK one cannot be drawn as one series.
    //   Detections nothing corroborates are left out whatever the hide-invalid toggle says:
    // following the tags the station is sure of is what this plot is for, where showing
    // everything that was heard is the tally's job.
    tsTagsShow() {
        try {
            const interval = TimeSeries.intervals[this.ts_ix]
            const limit = TimeSeries.limits[this.ts_ix]
            const lastBucket = Math.floor(Date.now() / interval)
            const firstBucket = lastBucket - limit + 1

            // count each tag per bin, and in total so the busiest can be picked out below
            const counts = {}   // label -> Array(limit) of detections in that bin
            const totals = {}   // label -> detections across the whole range
            for (const e of this.tagBuffer) {
                if (this.detectionUncorroborated(e)) continue
                const bucket = Math.floor(e.time / interval)
                if (bucket < firstBucket || bucket > lastBucket) continue
                const label = e.lotek ? this.ppmLabel(e.tagId) : e.tagId
                if (!counts[label]) {
                    counts[label] = Array(limit).fill(0)
                    totals[label] = 0
                }
                counts[label][bucket - firstBucket]++
                totals[label]++
            }

            // a station can hear more tags at once than a plot can tell apart, so draw the
            // busiest and leave the rest to the tally, which has room for all of them
            const labels = Object.keys(counts)
                .sort((a, b) => totals[b] - totals[a] || a.localeCompare(b))
                .slice(0, MAX_TAG_SERIES)

            const { factor } = rateScale(interval)
            const data = Array(limit)
            for (let i = 0; i < limit; i++) {
                data[i] = [ (firstBucket + i) * interval / 1000,
                    ...labels.map(l => counts[l][i] * factor) ]
            }
            FlexDash.set('detections/tags/data', data)
            FlexDash.set('detections/tags/labels', labels)
        } catch(e) {
            console.warn("tsTagsShow", e)
        }
    }

    // process a pulse from a lotek radio
    tsGotPulse(info) {
        // p6,1681004979.0929,3.785,-29.66,-54.81,25.6
        // port, ts, dfreq, sig, noise, snr
        try {
            const f = info.split(',')
            if (f.length < 6) return
            const mm = f[0].match(/^p(\d+)/)
            if (!mm) return
            const port = mm[1]
            const time = Math.round(parseFloat(f[1])*1000)
            const noise = parseFloat(f[4])
            const snr = parseFloat(f[5])
            if (this.ts[port]?.pulses) this.ts[port].pulses.add(time, 1)
            if (this.ts[port]?.noise) this.ts[port].noise.avg(time, noise)
            if (this.ts[port]?.snr) this.ts[port].snr.avg(time, snr)
        } catch (e) {
            console.warn("tsGotPulse", e)
        }
    }

    tsGotRate(port, now, rate) {
        try {
            const time = Math.round(now)
            port = port.replace(/^[a-z]/, '');
            // console.log(`tsGotRate: ${port} ${time} ${rate} ${Object.keys(this.ts).join(",")}`)
            if (this.ts[port]?.rate) this.ts[port].rate.avg(time, rate)
            if (this.ts[port]?.rate) {
                const foo = this.ts[port].rate
                // console.log("tsGotRate", foo)
            }
        } catch (e) {
            console.warn("tsGotRate", e)
        }
    }

    // update a graph, what: lotek-tags, lotek-pulses, lotek-noise, ctt-tags
    tsShow(what) {
        const [prefix, series] = what.split('-')
        // assemble the set of time-series to show
        const tsSet = []
        const labels = []
        for (const port in this.ts) {
            if (series in this.ts[port] && this.ts[port][series].name.startsWith(prefix)) {
                tsSet.push(this.ts[port][series])
                labels.push(`port ${port}`)
            }
        }
        //console.log(`tsShow: ${what} ${tsSet.length} devices:`, tsSet.length)
        // get the data together
        if (tsSet.length == 0) {
            // the full name, not just the series: the plots are bound to detections/<what>,
            // and detections/tags in particular is the per-tag plot's own subtree
            FlexDash.set(`detections/${what}`, { data: [], labels })
            return
        }
        const now = Date.now()
        const range = TimeSeries.ranges[this.ts_ix]
        const [times, values] = tsSet[0].get(range, now)
        //console.log("Got:", values)
        const interval = TimeSeries.intervals[this.ts_ix]
        // noise and snr are levels, rate is already per second, and the unique counts are
        // counts of distinct tags rather than of detections: none of those is a detection
        // rate to be rescaled. Everything else is a count per bin shown as a rate.
        const { factor } = rateScale(interval)
        const fct = ['noise','snr','rate','unique_tags','unique_validated_tags'].includes(series)
            ? v => v
            : v => v == null ? null : v * factor
        const data = times.map((t, i) => [Math.floor(t/1000), fct(values[i])])
        for (let i = 1; i < tsSet.length; i++) {
            const [times, values] = tsSet[i].get(range, now)
            if (times.length != data.length) throw new Error("tsShow: times length mismatch")
            if (Math.floor(times[0]/1000) != data[0][0]) throw new Error("tsShow: data start mismatch")
            for (let j=0; j<data.length; j++) data[j].push(fct(values[j]))
        }
        const title = what.replace('-',' ') + " (" + range + ")" // can't set dynamic title :-(
        FlexDash.set(`detections/${what}`, { data, labels, title })
        //console.log(`tsShow: ${what} ${now} ${data.length} points, labels=${labels}`)
        //onsole.log(data)
    }

    // generate some random data, useful for testing only
    tsGenRandom() {
        const now = Date.now()
        console.log("tsGenRandom", Object.keys(this.ts))
        for (const port in this.ts) {
            const ts = this.ts[port]
            if (ts.pulses) {
                this.tsGotTag(`L${port},${now/1000},tag,0,0,0,0,${-50-Math.random()*10},0,0,0,0,166.38`)
                this.tsShow('lotek-tags')
                this.tsGotPulse(`p${port},${now/1000},0,0,${-50-Math.random()*10}`)
                this.tsShow('lotek-pulses')
                this.tsShow('lotek-noise')
                this.tsShow('lotek-snr')
                this.tsShow('lotek-rate')
            } else {
                this.tsGotTag(`T${port},${now/1000},12345678,0,1`)
                this.tsShow('ctt-tags')
                this.tsShow('ctt-validated_tags')
                this.tsShow('ctt-unique_validated_tags')
            }
        }
    }

    // refresh the currently shown graphs
    tsRefresh() {
        try {
            // catch up all the graphs
            const now = Date.now()
            for (const port in this.ts) {
                const ts = this.ts[port]
                for (const series in ts) {
                    const fill = ['noise','snr','rate'].includes(series) ? null : 0
                    ts[series].append(now, fill, undefined)
                }
            }
            // trim tag buffer to max range window
            const maxAge = TimeSeries.limits[TimeSeries.limits.length-1] * TimeSeries.intervals[TimeSeries.intervals.length-1]
            const cutoff = Date.now() - maxAge
            const trimIdx = this.tagBuffer.findIndex(e => e.time >= cutoff)
            if (trimIdx > 0) this.tagBuffer.splice(0, trimIdx)
            // drop PPM tags whose last detection has aged out of the buffer along with it,
            // so what is remembered about intervals cannot outlive the detections behind it
            for (const tagId in this.ppmTags) {
                if (this.ppmTags[tagId].last < cutoff) delete this.ppmTags[tagId]
            }

            // display
            for (const what of ['lotek-tags', 'lotek-pulses', 'lotek-noise', 'lotek-snr',
                    'lotek-rate', 'ctt-tags', 'lotek-unique_tags', 'ctt-unique_tags',
                    'ctt-validated_tags', 'ctt-unique_validated_tags']) {
                this.tsShow(what)
            }
            this.tsTagsShow()
            this.tsTallyShow()
            this.sysmonShow()
        } catch (e) {
            console.warn("tsRefresh", e)
        }
    }

    // save all the time-series to file
    tsSave() {
        try {
            for (const port in this.ts) {
                const ts = this.ts[port]
                for (const series in ts) {
                    ts[series].save() // only does something if it's dirty
                }
            }
            for (const key in this.ts_sysmon) {
                this.ts_sysmon[key].save()
            }
        } catch (e) {
            console.warn("tsRefresh", e)
        }
    }

    // the user clicked a range button, switch the range for the charts
    handle_dash_detection_range(range) {
        try {
            const ix = TimeSeries.ranges.indexOf(range)
            if (ix < 0) { console.log("handle_dash_detection_range: bad range", range); return }

            let intv = TimeSeries.intervals[ix]/1000 // in seconds
            if (intv < 120) intv += "s"
            else if (intv < 7200) intv = Math.round(intv/60) + "m"
            else if (intv < 2*86400) intv = Math.round(intv/3600) + "h"
            else intv = Math.round(intv/86400) + "d"
            FlexDash.set("detections/interval", intv)
            // the plots' y-axis unit follows the range: see rateScale
            FlexDash.set("detections/rate_unit", rateScale(TimeSeries.intervals[ix]).unit)

            this.ts_ix = ix
            PowerMon.setRange(range)
            this.tsRefresh()

            if (this.tsRefreshInterval) clearInterval(this.tsRefreshInterval)
            this.tsRefreshInterval = setInterval(() => this.tsRefresh(), TimeSeries.intervals[ix])
        } catch (e) {
            console.warn("tsRefresh", e)
        }
    }

    // Whether nothing corroborates a buffered detection. What corroboration there is to be
    // had depends on the receiver: an FSK record carries the verdict of the CRC check the
    // receiver ran against the ID the tag embeds, while a PPM detection has nothing to
    // check and is uncorroborated for as long as its tag's burst interval is unknown. An
    // FSK record from a receiver that reports no verdict at all is not a failed check, so
    // it is left in.
    //   Note this is a property of detections, not of tags: an FSK tag with a few bad reads
    // among good ones still counts, with those reads left out.
    detectionUncorroborated(e) {
        return e.lotek ? this.ppmIsInvalid(e.tagId) : e.invalid
    }

    // Whether the hide-invalid toggle takes a buffered detection out of the tally.
    tallyHidden(e) {
        return this.hide_invalid_tags && this.detectionUncorroborated(e)
    }

    // compute tag-detection tally for the current range and push to FlexDash
    tsTallyShow() {
        try {
            const ix = this.ts_ix
            const window = TimeSeries.limits[ix] * TimeSeries.intervals[ix]
            const cutoff = Date.now() - window

            const typeCode = {
                'funcubeProPlus': 'FCD', 'funcubePro': 'FCD',
                'rtlsdr': 'RTL', 'airspy': 'ASM', 'airspyhf': 'AHF',
                'CTT/CornellRcvr': 'CTT', 'DigiBabel': 'DB', 'NanoBabel': 'NB',
            }
            const ports = Object.keys(this.ts).sort((a, b) => parseInt(a) - parseInt(b))
            const columns = ['Tag ID', ...ports.map(port => {
                const type = this.portMeta[port]?.type || ''
                // match on prefix in case type was later refined (e.g. "rtlsdr/R820T2")
                const code = typeCode[type] || Object.entries(typeCode).find(([k]) => type.startsWith(k))?.[1] || ''
                return code ? `p${port} (${code})` : `p${port}`
            })]

            const entries = this.tagBuffer.filter(e => e.time >= cutoff && !this.tallyHidden(e))
            const tallyMap = {}
            for (const {port, tagId, lotek} of entries) {
                // a PPM tag is listed under its interval as well as its ID once it has one;
                // the label is a function of the ID alone, so rows cannot be split by it
                const label = lotek ? this.ppmLabel(tagId) : tagId
                if (!tallyMap[label]) tallyMap[label] = {}
                tallyMap[label][port] = (tallyMap[label][port] || 0) + 1
            }

            const data = Object.entries(tallyMap)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([tagId, portCounts]) => [tagId, ...ports.map(p => portCounts[p] || 0)])

            FlexDash.set('detections/tally/data', data)
            FlexDash.set('detections/tally/columns', columns)
        } catch(e) {
            console.warn("tsTallyShow", e)
        }
    }

    // ===== Deployment configuration

    setDeployment() {
        // let data = Object.fromEntries(
        //     Object.entries(Deployment.data).map(e => 
        //         [ e[0].replace(/_/g,' '),
        //           e[0].includes('password') ? "********" : e[1]]
        // ))
        // delete data['module options']
        // let fields = ['short label', 'memo', 'upload username', 'upload password']
        FlexDash.set('deployment', {
            fields: ["memo"],
            // fields: ["label","memo"],
            data: { label: Acquisition.label, memo: Acquisition.memom, agc: Acquisition.agc?"on":"off" },
        })
        RTLSDR.enableAGC = !!Acquisition.agc
    }

    handle_dash_deployment_update(update) {
        console.log("handle_dash_deployment_update", update)
        Acquisition.update(Object.fromEntries(
            Object.entries(update).map(e => [e[0].replace(/ /g,'_'), e[1]])))
        this.setDeployment()
        // FlexDash.set('motus_login', `checking...`)
        // this.matron.emit("motus-creds")
    }

    handle_dash_enable_agc(value) {
        const enabled = value == 'on'
        RTLSDR.enableAGC = enabled
        Acquisition.update({ agc: enabled})
        this.setDeployment()
    }

    handle_dash_ppm_freq_change() {
        let ix = LotekFreqs.indexOf(Acquisition.lotek_freq)
        ix = (ix+1) % LotekFreqs.length
        this.setLotekFreq(LotekFreqs[ix], 'dashboard button')
    }

    setDashCreds(creds, message) {
        let data = Object.fromEntries(
            Object.entries(creds).map(e => [ e[0].replace(/_/g,' '), e[1]])
        )
        let fields = ['current password', 'new password', 'confirm new password']
        if (message) {
            console.log(`setDashCreds: ${message}`)
            data['message'] = message
            fields.unshift('message')
        }
        FlexDash.set('system_creds', { fields, data })
    }

    handle_dash_creds_update(update) {
        if (!(update['current password'] && update['new password'] && update['confirm new password'])) return
        let cp = update['current password'], np = update['new password']
        if (np != update['confirm new password']) {
            update['confirm new password'] = ""
            this.setDashCreds(update, "new passwords don't match")
            return
        }
        if (np.length < 8 || np.length > 32) {
            this.setDashCreds(update, "password must be 8 to 32 characters long")
            return
        }
        if (top100k.includes(np)) {
            this.setDashCreds(update, "please choose a less common password :-)")
            return
        }
        //Pam.authenticate(Machine.username, cp, (err) => {
        FlexDash.py_auth(Machine.username, cp, (err) => {
            if (err) {
                update['current password'] = ""
                this.setDashCreds(update, "incorrect current password")
            } else {
                // hash the pwd for the hotspot, uses the SSID as salt!
                const hpw = crypto.pbkdf2Sync(np, Machine.machineID, 4096, 256 / 8, "sha1").toString("hex")
                try {
                    CP.execFileSync("/usr/sbin/chpasswd", { input: `${Machine.username}:${np}\n` })
                    CP.execFileSync(wifi_hotspot, ["mode", "WPA-PSK", hpw])
                } catch(e) {
                    console.log("creds_update error", e)
                    return
                }
                this.setDashCreds({ current_password: "", new_password: "", confirm_new_password: ""},
                    "password updated")
            }
        }, {serviceName: 'login', remoteHost: 'localhost'})
    }

    // ===== Tag/Pulse detections for the last 5 minutes

    // shift/roll detection arrays by one element every 10 seconds
    detectionShifter() {
        this.detections.ctt.shift()
        this.detections.ctt.push(0)
        this.detections.lotek.shift()
        this.detections.lotek.push(0)
        FlexDash.set('detections_5min', this.detections)
    }

    detectionLogPush(data) {
        this.detection_log.push(data)
        let dll = this.detection_log.length
        if (dll > 100) this.detection_log.splice(0, dll-100)
        FlexDash.set("detection_log", this.detection_log.join("\n"))
    }

    fmtTagDetection(line) {
        const ll = line.trim().split(',')
        if (line[0] == 'L') {
            // Lotek tag: port,ts,fullID,freq,freq.sd,sig,sig.sd,noise,run.id,pos.in.run,slop,burst.slop,ant.freq
            const name = ll[2].replace(/@.*/, '')
            const ts = (new Date(parseFloat(ll[1])*1000)).toISOString().replace(/.*T/, '').replace(/\..+/, '')
            const snr = (parseFloat(ll[5]) - parseFloat(ll[7])).toFixed(1)
            return `TAG ${ll[0]} ${ts}: ${ll[2]} ${ll[3]}kHz snr:${snr}dB (${ll[5]}/${ll[7]}dB)`
        } else if (line[0] == 'T' || line[0] == 'n') {
            // CTT tag:
            return `TAG ${line}`
        } else {
            return line
        }
    }

    // Whether a detection record says, of itself, that it failed its integrity check.
    // Only DigiBabel reports this: its records carry a fifth field holding the result of
    // checking the CRC-8 the tag embeds in its ID -- 1 passed, 0 failed, -1 the receiver
    // used the older payload format that has no CRC to check. A CTT record ends at the
    // fourth field and a Lotek one is a different shape entirely, so requiring the "T"
    // prefix and the extra field keeps this from reading some other receiver's column.
    detectionIsInvalid(tag) {
        if (!tag.startsWith("T")) return false
        const fields = tag.trim().split(',')
        return fields.length > 4 && fields[4] === '0'
    }

    // Whether a detection record says, of itself, that it passed its integrity check.
    // This is deliberately not the negation of detectionIsInvalid: a record that carries
    // no verdict (a CTT receiver, or DigiBabel reporting the older CRC-less payload with
    // -1) is not invalid, but neither has anything about it been validated, so it stays
    // out of the validated-detections count.
    detectionIsValidated(tag) {
        if (!tag.startsWith("T")) return false
        const fields = tag.trim().split(',')
        return fields.length > 4 && fields[4] === '1'
    }

    // Whether the hide-invalid toggle keeps a detection out of the live log. An FSK record
    // reports its own CRC verdict; a PPM record is uncorroborated while its tag's burst
    // interval is still unknown. The detection has already gone through tsGotTag by the
    // time this is asked, so the hit that first makes a tag's interval measurable is itself
    // logged rather than being the last one dropped.
    detectionHiddenFromLog(tag) {
        if (!this.hide_invalid_tags) return false
        if (tag.startsWith("L")) {
            const tagId = tag.trim().split(',')[2]
            return !!tagId && this.ppmIsInvalid(tagId)
        }
        return this.detectionIsInvalid(tag)
    }

    handle_gotTag(tag) {
        if (!tag.match(/^[A-Za-z][0-9]/)) return
        if (tag.startsWith("T")) this.detections.ctt[this.detections.ctt.length-1]++
        FlexDash.set('detections_5min', this.detections)
        // count it before deciding whether to log it: for a PPM tag this detection may be
        // the one that pins down its burst interval, which is what the decision turns on
        if (!tag.startsWith("n")) this.tsGotTag(tag.trim())
        if (!this.detectionHiddenFromLog(tag))
            this.detectionLogPush(this.fmtTagDetection(tag))
        // direction finding
        if (this.df_enable && this.df_tags) {
            let tt = tag.trim().split(",")
            if (tt.length < 4) return
            let name = tt[2].replace(/.*#([^@]+)@.*/,'$1') // lotek mess
            let signal = tt.length > 7 ? (parseFloat(tt[5]) - parseFloat(tt[7])).toFixed(1) + "dB"
                                       : tt[3] + "dBm"
            if (name == this.df_tags.tag1 || name == this.df_tags.tag2 || this.df_tags.tag1 == "*") {
                this.dfLogPush(tt[0], name, signal)
            }
        }
    }

    handle_gotBurst(burst) {
        // { text, info, meanFreq, sdFreq, meanSig, sdSig, meanNoise, meanSnr }
        // info: [ s0.port, s0.ts/1000, this.tagid, ...intv, ...tags[this.tagid] ]
        const bf = Acquisition.burstfinder
        if (burst.src == 'BF' && bf.method != 'burstfinder' && !bf.both_ui) return

        this.tsGotTag(`L${burst.info[0]},${burst.info[1]},${burst.info[2]}`)
        // burstfinder reports a bare manufacturer ID, so this burst is only corroborated if
        // the ID has been heard at a spacing that yields an interval -- including just now
        if (this.hide_invalid_tags && this.ppmIsInvalid(burst.info[2])) return

        const ts = (new Date(burst.info[1]*1000)).toISOString().replace(/.*T/, '').replace(/\..*/, '')
        const meanFreq = parseFloat(burst.meanFreq).toFixed(3)
        const sdFreq = parseFloat(burst.sdFreq).toFixed(3)
        const minSnr = parseFloat(burst.minSnr).toFixed(1)
        this.detectionLogPush(
            `BUR B${burst.info[0]} ${ts}: #${this.ppmLabel(burst.info[2])} ${meanFreq}kHz±${sdFreq} snr:${minSnr}dB src=${burst.src}`
        )
    }

    handle_vahData(line) {
        //console.log(`vahData: ${data.toString().replace(/\n/g, '\\n').replace(/\r/g, '\\r')}`)
        if (line.startsWith("p")) {
            this.detections.lotek[this.detections.lotek.length-1]++
            if (!Acquisition.burstfinder.filter_ui) {
                // convert to something more readable
                const ll = line.trim().split(',')
                const port = parseInt(ll[0].slice(1))   // "p12" -> 12, "p2" -> 2
                const last_ts = this.pulse_ts[port] || 0
                const this_ts = parseFloat(ll[1])*1000
                const delta_ms = this_ts - last_ts < 120_000 ? "Δ"+(this_ts-last_ts).toFixed(1)+"ms" : ""
                this.pulse_ts[port] = this_ts
                const ts = (new Date(this_ts)).toISOString().replace(/.*T/, '').replace(/\..*/, '')
                const snr = parseFloat(ll[5]).toFixed(1)
                this.detectionLogPush(
                    `PLS ${ll[0]} ${ts}: ${ll[2]}kHz snr:${snr}dB ` +
                    `(${parseFloat(ll[3]).toFixed(1)}/${parseFloat(ll[4]).toFixed(1)}dB) ${delta_ms}`
                )
            }
            this.tsGotPulse(line.trim())
        } else if (line.startsWith("F")) {
            // broadband-interference flood interval: F<port>,<start_ts>,<end_ts>,<n_dropped>
            const ff = line.trim().split(',')
            const port = parseInt(ff[0].slice(1))
            const start_ts = parseFloat(ff[1]) * 1000
            const end_ts   = parseFloat(ff[2]) * 1000
            const dropped  = parseInt(ff[3]) || 0
            const fmt = t => (new Date(t)).toISOString().replace(/.*T/, '').replace(/\..*/, '')
            const dur = ((end_ts - start_ts) / 1000).toFixed(1)
            this.detectionLogPush(
                `FLOOD F${port} ${fmt(start_ts)}-${fmt(end_ts)}: ` +
                `broadband interference, ${dur}s, ${dropped} pulses dropped`
            )
        }
        FlexDash.set('detections_5min', this.detections)
    }

    handle_grhData(line) {
        this.handle_vahData(line);
    }

    handle_vahRate(port, now, rate) { this.tsGotRate(port, now, rate)}

    // capture VAH number of frames (samples) received for reporting via this.monitoring
    handle_vahFrames(port, now, frames) {
        port = port.replace(/^[a-z]/, '');
        FlexDash.set(`samples/${port}/frames`, frames)
        FlexDash.set(`samples/${port}/at`, now)
    }

    // handle tag database upload
    handle_dash_upload_tagdb(phase, info, resp) {
        if (phase === 'begin' && resp) {
            resp(info.size > 0 && info.size < 10*1024*1024 && TAGDBFILE)
        } else if (phase === 'done') {
            console.log("Tag DB upload done:", info)
            this.matron.emit("tagDBChg")
        }
    }

    // ===== Direction finding

    handle_dash_df_tags(tags) {
        if (typeof tags === 'object' && 'tag1' in tags && 'tag2' in tags) {
            this.df_tags = tags
            FlexDash.set("df_tags", tags)
            console.log("DF tags: " + JSON.stringify(tags))
        }
    }

    handle_dash_df_enable(en) {
        this.df_enable = en == true || en == "ON"
        FlexDash.set('df_enable', this.df_enable ? "ON" : "OFF")
        console.log("DF " + (this.df_enable ? "enabled" : "disabled"))
    }

    dfLogPush(port, name, signal) {
        const ts = new Date().toISOString().replace(/.*T/, '').replace(/\..+/, '')
        this.df_log.push(port + " " + ts + " " + name + " " + signal)
        let dfl = this.df_log.length
        // keep a fixed number of lines
        if (dfl > 10) this.df_log.splice(0, dfl-10)
        //console.log("df log: " + this.df_log.join(" | "))
        FlexDash.set("df_log", this.df_log.join("\n"))
    }

    // ===== /data file enumeration, download, (and upload?)

    // updateDetectionStats transforms the stats as they come from DataFiles into the format
    // required by the TimePLot widget of FlexDash, i.e. uPlot.
    // uPlot wants an array indexed by time, with each element being an array of values, the first
    // value being the X coordinate, and the rest being the series.
    updateDetectionStats(daily, hourly) {
        // get series names
        let series = Object.values(daily).reduce((series, day) => {
            Object.keys(day).forEach(d => series.add(d))
            return series
        }, new Set())
        series = Array.from(series.values()).sort()
        console.log(`updateDetectionStats: series=${series}`)

        // pivot daily stats
        const secs_per_day = 24*3600
        let today = Math.trunc(Date.now()/1000/secs_per_day)*secs_per_day
        let daily_data = Array(100)
        for (let i = 0; i < 100; i++) {
            const day = today - (99-i)*secs_per_day
            daily_data[i] = [day, ...series.map(s =>
                day in daily && s in daily[day]? daily[day][s] : null)]
        }
        FlexDash.set("detection_series", series.map(s => s=='all' ? 'lotek' : s))
        FlexDash.set("detections_daily", daily_data)

        // pivot hourly stats
        const secs_per_hour = 3600
        let curhour = Math.trunc(Date.now()/1000/secs_per_hour)*secs_per_hour
        let hourly_data = Array(100)
        for (let i = 0; i < 100; i++) {
            const hour = curhour - (99-i)*secs_per_hour
            hourly_data[i] = [hour, ...series.map(s =>
                hour in hourly && s in hourly[hour]? hourly[hour][s] : null)]
        }
        FlexDash.set("detections_hourly", hourly_data)
    }

    // user pressed a download button, we need to turn-around and tell the dashboard to
    // actually perform the download (yes, it's a bit convoluted)
    // what: new/all/last
    handle_dash_download(what, socket) {
        FlexDash.download(socket, `/data-download/${what}`, 'foo.zip')
    }
    // To download through websocket see: https://stackoverflow.com/questions/29066117

    // Handle GET request to download data files
    // See https://stackoverflow.com/a/61313182/3807231
    async data_download(req, resp) {
        console.log("data_download:", req.params.what)
        // combine same-boot text files into fewer, larger ones before building the archive list,
        // so there's less to parse through once it's downloaded and unpacked. Express 4 doesn't
        // catch async route handler rejections, so guard this explicitly.
        try {
            await DataFiles.repackForDownload(req.params.what)
        } catch (e) {
            console.log(`data_download: repack failed: ${e}`)
        }
        let files = DataFiles.downloadList(req.params.what)
        if (!files) {
            resp.writeHead(200, {'Content-Type': 'text/plain'})
            resp.send()
            return
        }
        // download date, will be recorded in "database"
        let now = new Date()
        let filename = Machine.machineID + "-" + now.toISOString() + ".zip"
        // tell the browser that we're sending a zip file
        resp.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-disposition': 'attachment; filename=' + filename
        })
        // stream zip archive into response
        console.log(`Streaming ZIP with ${files.length} files`)
        let archive = AR('zip', { zlib: { level: 1 } }) // we're putting .gz files in...
        archive.pipe(resp)
        files.forEach(f => archive.file(f, { name: Path.basename(f) }))
        archive.finalize()
        // update the database with the date of the download
        let date = Math.trunc(now.getTime()/1000)
        DataFiles.updateUpDownDate('downloaded', files, date)
    }

    handle_dash_upload(_, socket) {
        MotusUp.uploadSoon(true) // force upload asap
    }

    // ===== Software updates

    // toggle to enable/disable all the software update functionality
    handle_dash_software_enable(value) {
        FlexDash.set('software/enable', value)
        if (!value) FlexDash.set('software/enable_upgrade', false)
    }
    // Kill-switch for uploads to motus.org. Persisted in acquisition.json so it survives a
    // reboot: someone who turns uploads off (e.g. a receiver on a metered link, or data being
    // held back pending a fix) should not have them silently resume on the next restart.
    // motus_up.js reads Acquisition.disable_uploads and skips uploading while it's set; files
    // keep accumulating on disk and go out once it's turned back off.
    handle_dash_disable_uploads(value) {
        const disable = !!value
        Acquisition.update({ disable_uploads: disable })
        // Re-publish unconditionally, even when Acquisition.update() saw no change, so the
        // switch snaps back to the real state instead of sitting where the click left it.
        FlexDash.set('software/disable_uploads', disable)
        // Re-enabling: kick an upload right away rather than waiting for the next datafile
        // rotation (up to an hour) to drain whatever piled up while uploads were off.
        if (!disable) MotusUp.uploadSoon(true)
    }

    // Developer mode: exposes extra diagnostics/unsafe-for-field controls elsewhere in the
    // codebase. Persisted in acquisition.json so it survives a reboot, and readable anywhere
    // as Acquisition.developer_mode (the "acquisition" matron event also carries it).
    handle_dash_developer_mode(value) {
        const enabled = !!value
        Acquisition.update({ developer_mode: enabled })
        // Re-publish unconditionally, even when Acquisition.update() saw no change, so the
        // switch snaps back to the real state instead of sitting where the click left it.
        FlexDash.set('software/developer_mode', enabled)
        // Switching developer mode on is the moment the view becomes visible, and switching
        // it off is the moment it must be cleared.
        this.publishKnownDevices()
    }

    // toggle to enable/disable all the software update functionality
    handle_dash_allow_shutdown(value) {
        FlexDash.set('software/enable_shutdown', value)
        this.allow_poweroff = value
    }

    // show and toggle release train
    releasemap = {stable:'bookworm',testing:'booktest',bookworm:'stable',booktest:'testing'}
    handle_dash_toggle_train(value) {
        FlexDash.set('software/train', value)
        if (['stable','testing'].includes(value)) {
            value = this.releasemap[value]
            Fs.readFile('/etc/apt/sources.list.d/sensorgnome.list', (err, data) => {
                if (err) {
                    console.log("Error reading sensorgnome.list:", err)
                    return
                }
                data = data.toString().replace(/(bookworm|booktest)/, value)
                Fs.writeFile('/etc/apt/sources.list.d/sensorgnome.list', data, (err) => {
                    if (err) {
                        console.log("Error writing sensorgnome.list:", err)
                        return
                    } else {
                        console.log("Changed release train to", value)
                    }
                })
            })
        }
    }
    setDashTrain() {
        Fs.readFile('/etc/apt/sources.list.d/sensorgnome.list', (err, data) => {
            if (err) {
                console.log("Error reading sensorgnome.list:", err)
                return
            }
            let train = data.toString().match(/(bookworm|booktest)/)
            if (train) {
                FlexDash.set('software/train', this.releasemap[train[1]])
            }
        })
    }

    handle_dash_software_restart() { Upgrader.restart() }
    handle_dash_software_reboot() { Upgrader.reboot() }
    handle_dash_software_shutdown() {
        if (this.allow_poweroff) Upgrader.shutdown()
    }
    handle_dash_software_check() { Upgrader.check() }
    handle_dash_software_upgrade(what) { Upgrader.upgrade(what) }

    // download logs button (what must be "all" for now)
    handle_dash_download_logs(what, socket) {
        FlexDash.download(socket, `/logs-download/${what}`, 'logs.zip')
    }

    // Handle GET request to download log files
    // See https://stackoverflow.com/a/61313182/3807231
    logs_download(req, resp) {
        console.log("log_download:", req.params.what)
        let files = Fs.readdirSync("/var/log", 'utf8')
        files = files.
            filter(f => f.startsWith("sg-control")||f.startsWith("syslog")).
            map(f=>'/var/log/'+f)
        //files.push("/var/log/syslog")
        let now = new Date()
        let filename = Machine.machineID + "-" + now.toISOString() + "-logs.zip"
        // tell the browser that we're sending a zip file
        resp.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-disposition': 'attachment; filename=' + filename
        })
        // stream zip archive into response
        console.log(`Streaming ZIP with ${files.length} log files`)
        let archive = AR('zip', { zlib: { level: 1 } }) // we're putting .gz files in...
        archive.pipe(resp)
        files.forEach(f => archive.file(f, { name: Path.basename(f) }))
        archive.finalize()
    }

    // ===== Remote management

    setRemoteManagement(new_config) {
        Fs.readFile(remote_access, (err, data) => {
            if (err) {
                console.log(`Error reading ${remote_access}: ${err}`)
                return
            }
            try {
                const config = JSON.parse(data)
                if (new_config) {
                    Object.assign(config, new_config)
                    Fs.writeFile(remote_access, JSON.stringify(config), (err) => {
                        if (err) console.log(`Error writing ${remote_access}: ${err}`)
                    })
                }
                FlexDash.set('remote/cmds', config.commands ? "enabled" : "disabled")
                config.webui = false // always show webui as disabled for now
                FlexDash.set("remote/webui", config.webui ? "enabled" : "disabled")
            } catch(e) {
                console.log(`Error parsing ${remote_access}: ${e}`)
            }
        })
    }

    handle_dash_remote_cmds(value) {
        const v = value === true || value == "enabled"
        this.setRemoteManagement({ commands: v })
    }
    handle_dash_remote_webui(value) {
        const v = value === true || value == "enabled"
        this.setRemoteManagement({ webui: v })
    }

    // ===== Sixfab UPS HAT information

    // get all the available info about the UPS HAT from a custom python script that queries the
    // sixfab power-api. This produces a bunch of json metrics which we just dump into flexdash.
    // It returns true if successful, false otherwise
    getUpsHatInfo() {
        return new Promise((resolve, reject) => {
            ChildProcess.execFile(SixfabUpsHat, (code, stdout, stderr) => {
                //console.log(`Exec "${cmd} ${args.join(" ")}" -> code=${code} stdout=${stdout} stderr=${stderr}`)
                if (code || stderr) reject(new Error(`${SixfabUpsHat} failed: ${stderr||code}`))
                try {
                    let data = JSON.parse(stdout)
                    FlexDash.set('ups_hat', data)
                    resolve(true)
                    // if the UPS HAT says that we should shut down, do it
                    if (data['shutdown']) {
                        console.log("UPS HAT says we should shut down")
                        MotusUp.uploadSoon(true) // force upload asap
                        // shut down before next HAT query
                        setTimeout(() => Upgrader.shutdown(), 50*1000)
                    }
                } catch (e) {
                    //console.log(`Got : ${stdout}`)
                    FlexDash.set('ups_hat', {input: {status:"error querying HAT"}, system:{}, battery:{}})
                    reject(new Error(`${SixfabUpsHat} failed: ${e}`))
                }
            })
        })
    }

    startUpsHatUpdater() {
        let ok = this.getUpsHatInfo()
        .then(() => {
            setInterval(() => this.getUpsHatInfo(), 60*1000)
        })
        .catch((e) => {
            console.log("Assuming no Sixfab UPS HAT:", e.message)
            FlexDash.set('ups_hat', {input: {status:"HAT not installed"}, system:{}, battery:{}})
        })
    }

    // ===== Network usage collected by vnStat

    updateNetUsage() {
        ChildProcess.execFile(vnstat, (code, stdout, stderr) => {
            //console.log(`Exec "${cmd} ${args.join(" ")}" -> code=${code} stdout=${stdout} stderr=${stderr}`)
            if (code || stderr) {
                console.log(`${vnstat} failed: ${stderr||code}`)
                return
            }
            try {
                // rows: [iface, when, rx, tx, total, predicted]
                const data = []
                let iface = '??'
                for (const line of stdout.split('\n')) {
                    const words = line.split(/  */)
                    if (words[0] == "") words.shift()
                    if (words.length == 1 && words[0].endsWith(':')) {
                        data.push(['','',words[0].slice(0,-1),'',''])
                    } else if (words.length == 0) {
                        // ignore
                    } else if (words[0].endsWith(':')) {
                        // ignore ("Not enough data available yet")
                    } else if (words[0] == 'rx') {
                        // ignore (header)
                    } else if (words[3] == '/') {
                        let row = [words.shift()]
                        while (words.length > 0) {
                            const w = words.shift()
                            if (w == '--') row.push('--')
                            else row.push(`${w} ${words.shift()}`)
                            if (words.length > 0 && words[0] == '/') words.shift()
                        }
                        data.push(row)
                    }
                }
                FlexDash.set('net_usage_data', data)
                FlexDash.set('net_usage_columns', ['when', 'rx', 'tx', 'total', 'predicted'])
            } catch (e) {
                //console.log(`Got : ${stdout}`)
                FlexDash.set('net_usage_data', {})
                console.log(`${vnstat} parsing failed:`, e)
            }
        })

        CellMan.getCellPriority().then(prio => FlexDash.set('cellular/priority', prio))
    }

    // ===== Return monitoring data in json format
    // This is in the dashboard module because most of the data is grabbed from the dashboard
    // state variables.
    monitoring() {
        return {
            radios: {
                counts: FlexDash.get('radios'),
                devices: FlexDash.get('devices'),
                samples: FlexDash.get('samples'),
                state: FlexDash.get('radio_state'),
            },
            detections: {
                series: FlexDash.get('detection_series'),
                daily: FlexDash.get('detections_daily'),
                hourly: FlexDash.get('detections_hourly'),
                tagdb: FlexDash.get('tagdb'),
            },
            gps: FlexDash.get('gps'),
            uploads: {
                result: FlexDash.get('motus_upload'),
                project_id: FlexDash.get('motus_recv/project_id'),
                deployment_status: FlexDash.get('motus_recv/status'),
            },
            files: {
                summary: FlexDash.get('data_file_summary'),
            },
            network: {
                wifi: FlexDash.get('net_wifi_state'),
                hotspot: FlexDash.get('net_hotspot_state'),
                cell: FlexDash.get('cellular/state'),
                inet: FlexDash.get('net_default_route'),
            },
            cell_info: FlexDash.get('cellular/info'),
        }
    }

}

module.exports = Dashboard
