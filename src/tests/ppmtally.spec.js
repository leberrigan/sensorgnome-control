// The tally table, the per-tag plot and the detection log, driven through the same
// dashboard methods sg-control calls.
//
// dashboard.js is written to run on a station, so two things have to be stood in for to
// import it anywhere else: the web portal's password list, which it reads at import time
// from /opt/sensorgnome, and archiver, which it uses to build the download zips and which
// nothing here goes near.
jest.mock('archiver', () => ({}), { virtual: true })
jest.mock('fs', () => {
    const real = jest.requireActual('fs')
    return { ...real, readFileSync: (p, ...rest) =>
        // deliberately empty: nothing here reads the list, and standing it in with
        // real entries would leave a page of common passwords in the repo
        String(p).includes('top-100k-passwords') ? ''
            : real.readFileSync(p, ...rest) }
})

const Dashboard = require('dashboard.js')
const TimeSeries = require('timeseries.js')

// what FlexDash.set was last given for each path
let published

beforeEach(() => {
    published = {}
    global.FlexDash = { set: (path, value) => { published[path] = value } }
})

// A dashboard with just the state the tally, plot and log paths touch, and no constructor:
// the real one subscribes to the matron bus and reads from /data on the device.
function dash(ports = ['1'], portTypes = {}) {
    const d = Object.create(Dashboard.prototype)
    d.ppmTags = {}
    d.tagBuffer = []
    d.ts = {}
    d.portMeta = {}
    for (const p of ports) {
        d.ts[p] = {}                                   // no TimeSeries: tsGotTag skips them
        d.portMeta[p] = { type: portTypes[p] || 'funcubeProPlus' }
    }
    d.uniqueTagBuckets = {}
    d.uniqueValidatedTagBuckets = {}
    d.ts_ix = 0                                        // the '5mins' range: 10s bins
    d.hide_invalid_tags = false
    return d
}

const secs = ms => (ms/1000).toFixed(4)

// A find_tags / burstfinder PPM detection record, as tagfinder.js and burstfinder.js emit
// them: "L<port>,<time>,<tagid>,..."
const ppm = (port, time, tagId) => `L${port},${secs(time)},${tagId},3.8,0.01,-25.5`
// A DigiBabel FSK detection, whose 5th field is the receiver's CRC-8 verdict
const fsk = (port, time, tagId, valid) => `T${port},${secs(time)},${tagId},-96,${valid}`

const tallyRows = () => published['detections/tally/data']
const tallyIds = () => tallyRows().map(r => r[0])

describe('PPM burst intervals in the tally', () => {
    it('labels a PPM tag with its interval once there is one', () => {
        const d = dash()
        const t = Date.now() - 60000
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsTallyShow()
        expect(tallyIds()).toEqual(['1234'])          // heard once: no interval yet

        d.tsGotTag(ppm(1, t + 5100, '1234'))
        d.tsTallyShow()
        expect(tallyIds()).toEqual(['1234 @ 5.1'])
        expect(tallyRows()[0][1]).toBe(2)             // both detections counted on port 1
    })

    it('keeps a tag on one row as its label gains the interval', () => {
        // the label is worked out from the id when the table is drawn, not stored per
        // detection, so earlier detections cannot be left behind under the bare id
        const d = dash()
        const t = Date.now() - 120000
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsGotTag(ppm(1, t + 19900, '1234'))
        d.tsGotTag(ppm(1, t + 39800, '1234'))
        d.tsTallyShow()
        expect(tallyRows()).toEqual([['1234 @ 19.9', 3]])
    })

    it('leaves a find_tags id alone, since it already carries its interval', () => {
        const d = dash()
        const t = Date.now() - 60000
        const id = 'TestTags#1.1@166.38:25.1'
        d.tsGotTag(ppm(1, t, id))
        d.tsGotTag(ppm(1, t + 25100, id))
        d.tsTallyShow()
        expect(tallyIds()).toEqual([id])              // not "...:25.1 @ 25.1"
    })

    it('trusts the tag database over a measurement that disagrees', () => {
        // a find_tags id names the interval the database holds; bursts missed on air
        // cannot talk it down
        const d = dash()
        const t = Date.now() - 120000
        const id = 'TestTags#1.1@166.38:25.1'
        d.tsGotTag(ppm(1, t, id))
        d.tsGotTag(ppm(1, t + 50200, id))             // two bursts' worth
        expect(d.ppmInterval(id)).toBe('25.1')
        expect(d.ppmIsInvalid(id)).toBe(false)
    })

    it('counts one tag heard on two ports in both columns', () => {
        const d = dash(['1', '2'])
        const t = Date.now() - 60000
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsGotTag(ppm(2, t + 40, '1234'))            // same burst, other port
        d.tsGotTag(ppm(1, t + 5100, '1234'))
        d.tsTallyShow()
        // the second port's copy is still a detection to tally, even though it is not a
        // second burst for the interval, which stays 5.1 and not 0.04
        expect(tallyRows()).toEqual([['1234 @ 5.1', 2, 1]])
    })

    it('names the receiver type in each port column', () => {
        const d = dash(['1', '3'], { 1: 'rtlsdr/R820T2', 3: 'DigiBabel' })
        d.tsGotTag(ppm(1, Date.now() - 1000, '1234'))
        d.tsTallyShow()
        expect(published['detections/tally/columns']).toEqual(
            ['Tag ID', 'p1 (RTL)', 'p3 (DB)'])
    })
})

describe('the hide-invalid toggle', () => {
    it('shows every tag while it is off', () => {
        const d = dash()
        const t = Date.now() - 60000
        d.tsGotTag(ppm(1, t, 'once'))                         // PPM, never corroborated
        d.tsGotTag(ppm(1, t + 1000, 'twice'))
        d.tsGotTag(ppm(1, t + 6100, 'twice'))                 // PPM, interval measured
        d.tsGotTag(fsk(1, t + 2000, '0FE36400', 0))           // FSK, CRC failed
        d.tsGotTag(fsk(1, t + 3000, '0FE36401', 1))           // FSK, CRC passed
        d.tsTallyShow()
        expect(tallyIds().sort()).toEqual(
            ['0FE36400', '0FE36401', 'once', 'twice @ 5.1'])
    })

    it('hides uncorroborated PPM tags and failed FSK detections while it is on', () => {
        const d = dash()
        const t = Date.now() - 60000
        d.tsGotTag(ppm(1, t, 'once'))
        d.tsGotTag(ppm(1, t + 1000, 'twice'))
        d.tsGotTag(ppm(1, t + 6100, 'twice'))
        d.tsGotTag(fsk(1, t + 2000, '0FE36400', 0))
        d.tsGotTag(fsk(1, t + 3000, '0FE36401', 1))
        d.hide_invalid_tags = true
        d.tsTallyShow()
        expect(tallyIds().sort()).toEqual(['0FE36401', 'twice @ 5.1'])
    })

    it('keeps an FSK detection from a receiver that reports no verdict', () => {
        // a legacy payload has no CRC to check, so it is not a failed check
        const d = dash()
        d.tsGotTag(`T1,${secs(Date.now() - 60000)},0FE36400,-96`)
        d.hide_invalid_tags = true
        d.tsTallyShow()
        expect(tallyIds()).toEqual(['0FE36400'])
    })

    it('hides and shows the same detections in the log', () => {
        const d = dash()
        const t = Date.now() - 60000
        const lone = ppm(1, t, 'once')
        const corroborated = [ppm(1, t + 1000, 'twice'), ppm(1, t + 6100, 'twice')]
        for (const rec of [lone, ...corroborated]) d.tsGotTag(rec)

        d.hide_invalid_tags = false
        expect(d.detectionHiddenFromLog(lone)).toBe(false)
        expect(d.detectionHiddenFromLog(fsk(1, t, '0FE36400', 0))).toBe(false)

        d.hide_invalid_tags = true
        expect(d.detectionHiddenFromLog(lone)).toBe(true)
        expect(d.detectionHiddenFromLog(corroborated[1])).toBe(false)
        expect(d.detectionHiddenFromLog(fsk(1, t, '0FE36400', 0))).toBe(true)
        expect(d.detectionHiddenFromLog(fsk(1, t, '0FE36401', 1))).toBe(false)
    })

    it('logs the detection that first corroborates a tag', () => {
        // the interval is worked out before the log decision is taken, so the second
        // detection of a tag is not itself hidden for having arrived uncorroborated
        const d = dash()
        const t = Date.now() - 60000
        d.hide_invalid_tags = true
        const second = ppm(1, t + 5100, '1234')
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsGotTag(second)
        expect(d.detectionHiddenFromLog(second)).toBe(false)
    })
})

describe('the per-tag plot', () => {
    it('carries both receiver families in the one stream', () => {
        const d = dash(['1', '2'])
        const t = Date.now() - 60000
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsGotTag(ppm(1, t + 5100, '1234'))            // PPM, interval measured
        d.tsGotTag(fsk(2, t + 2000, '0FE36401', 1))     // FSK, CRC passed
        d.tsTagsShow()
        expect(published['detections/tags/labels'].sort())
            .toEqual(['0FE36401', '1234 @ 5.1'])
        expect(published['detections/tags/data'][0]).toHaveLength(3)
    })

    it('plots only the tags the station can stand behind, whatever the toggle says', () => {
        const d = dash()
        const t = Date.now() - 60000
        d.tsGotTag(ppm(1, t, 'once'))                   // PPM, never corroborated
        d.tsGotTag(ppm(1, t + 1000, 'twice'))
        d.tsGotTag(ppm(1, t + 6100, 'twice'))           // PPM, interval measured
        d.tsGotTag(fsk(1, t + 2000, '0FE36400', 0))     // FSK, CRC failed
        d.tsGotTag(fsk(1, t + 3000, '0FE36401', 1))     // FSK, CRC passed
        for (const hide of [false, true]) {
            d.hide_invalid_tags = hide
            d.tsTagsShow()
            expect(published['detections/tags/labels'].sort())
                .toEqual(['0FE36401', 'twice @ 5.1'])
        }
    })

    it('plots an FSK tag from a receiver that reports no verdict', () => {
        // a legacy payload has no CRC to check, so it is not a failed check
        const d = dash()
        d.tsGotTag(`T1,${secs(Date.now() - 60000)},0FE36400,-96`)
        d.tsTagsShow()
        expect(published['detections/tags/labels']).toEqual(['0FE36400'])
    })

    it('draws the good reads of an FSK tag and leaves its bad ones out', () => {
        // the CRC verdict is per detection, so a tag with a few bad reads still appears
        const d = dash()
        const t = Date.now() - 60000
        d.tsGotTag(fsk(1, t, '0FE36401', 1))
        d.tsGotTag(fsk(1, t + 1000, '0FE36401', 0))
        d.tsGotTag(fsk(1, t + 2000, '0FE36401', 1))
        d.tsTagsShow()
        expect(published['detections/tags/labels']).toEqual(['0FE36401'])
        const perBin = 60*1000/TimeSeries.intervals[0]   // the 5-min range is drawn /min
        const total = published['detections/tags/data']
            .reduce((sum, row) => sum + row[1], 0)
        expect(total).toBeCloseTo(2*perBin, 6)         // the two good reads
    })

    it('keeps a PPM and an FSK tag of the same id apart', () => {
        // series are kept by label, and a measured PPM tag's label carries its interval,
        // so the two cannot be drawn as one series
        const d = dash(['1', '2'])
        const t = Date.now() - 60000
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsGotTag(ppm(1, t + 5100, '1234'))
        d.tsGotTag(fsk(2, t + 2000, '1234', 1))
        d.tsTagsShow()
        expect(published['detections/tags/labels'].sort()).toEqual(['1234', '1234 @ 5.1'])
    })

    it('publishes one row per bin and one column per tag, as a rate', () => {
        const d = dash()
        const interval = TimeSeries.intervals[0]        // 10s bins
        const limit = TimeSeries.limits[0]
        const t = Date.now() - 60000
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsGotTag(ppm(1, t + 5100, '1234'))
        d.tsTagsShow()

        const data = published['detections/tags/data']
        expect(data).toHaveLength(limit)
        expect(data.every(row => row.length === 2)).toBe(true)
        // first field of each row is the bin's time in seconds, ascending by one bin
        expect(data[1][0] - data[0][0]).toBe(interval/1000)
        // one detection in a 10s bin is 360 detections/hour, matching the sibling plots
        const perBin = 60*1000/interval                  // /min at this range
        expect(data.reduce((sum, row) => sum + row[1], 0)).toBeCloseTo(2*perBin, 6)
    })

    it('sums a tag heard on several ports into its one series', () => {
        const d = dash(['1', '2'])
        const t = Date.now() - 60000
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsGotTag(ppm(1, t + 5100, '1234'))
        d.tsGotTag(ppm(2, t + 5100 + 40, '1234'))       // same burst on the other port
        d.tsTagsShow()
        expect(published['detections/tags/labels']).toEqual(['1234 @ 5.1'])
        const perBin = 60*1000/TimeSeries.intervals[0]   // the 5-min range is drawn /min
        const total = published['detections/tags/data']
            .reduce((sum, row) => sum + row[1], 0)
        expect(total).toBeCloseTo(3*perBin, 6)        // all three detections, one series
    })

    it('draws the busiest tags when more are heard than a plot can tell apart', () => {
        const d = dash()
        // 25 corroborated tags, tag n heard n+1 times, all of it inside the plotted
        // range so that the counts are the whole of what was heard. The quietest are PPM
        // and the busiest FSK, so the cap has to be applied across both families at once
        // rather than per family.
        const t = Date.now() - 280000
        for (let n = 1; n <= 25; n++) {
            const id = `tag${String(n).padStart(2, '0')}`
            for (let burst = 0; burst <= n; burst++) {
                if (n <= 12) d.tsGotTag(ppm(1, t + 5100*burst, id))
                else d.tsGotTag(fsk(1, t + 5100*burst, id, 1))
            }
        }
        d.tsTagsShow()
        const labels = published['detections/tags/labels']
        expect(labels).toHaveLength(20)                // MAX_TAG_SERIES
        expect(labels[0]).toBe('tag25')                // the busiest comes first
        expect(labels).not.toContain('tag01 @ 5.1')    // the quietest are left out
        expect(labels).toContain('tag12 @ 5.1')        // both families are in the running
        expect(published['detections/tags/data'][0]).toHaveLength(21)
    })

    it('publishes empty series when nothing has been heard', () => {
        const d = dash()
        d.tsTagsShow()
        expect(published['detections/tags/labels']).toEqual([])
        expect(published['detections/tags/data']).toHaveLength(TimeSeries.limits[0])
    })
})

describe('the per-port plots, which share the detections tree', () => {
    it('clears a plot under its own path when no receiver has that series', () => {
        // 'lotek-tags' splits into the prefix 'lotek' and the series 'tags', and it is
        // the whole name that the plot is bound to: writing the series alone would land
        // on detections/tags, which is the per-tag PPM plot's subtree, and overwrite it
        const d = dash([])
        d.tsTagsShow()
        const plot = published['detections/tags/labels']
        d.tsShow('lotek-tags')
        expect(published['detections/lotek-tags']).toEqual({ data: [], labels: [] })
        expect(published['detections/tags']).toBeUndefined()
        expect(published['detections/tags/labels']).toBe(plot)
    })
})

describe('bounds on what is kept', () => {
    it('keeps only the last ten minutes of a tag\'s detections', () => {
        const PpmInterval = require('ppminterval.js')
        const d = dash()
        let t = Date.now() - 3600*1000
        for (let i = 0; i < 2000; i++) d.tsGotTag(ppm(1, t + i*2100, '1234'))
        const e = d.ppmTags['1234']
        expect(e.times.length).toBeLessThanOrEqual(PpmInterval.WINDOW_MS/2100 + 1)
        expect(e.times[e.times.length-1] - e.times[0])
            .toBeLessThanOrEqual(PpmInterval.WINDOW_MS)
        expect(e.interval).toBeCloseTo(2.1, 1)         // still measured, from what is kept
    })

    it('holds on to an interval through a silence', () => {
        // the interval is the tag's, not a reading of how well it is heard now
        const d = dash()
        const t = Date.now() - 3600*1000
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsGotTag(ppm(1, t + 5100, '1234'))
        expect(d.ppmInterval('1234')).toBe('5.1')
        d.tsGotTag(ppm(1, Date.now(), '1234'))         // an hour later, on its own
        expect(d.ppmInterval('1234')).toBe('5.1')
        expect(d.ppmIsInvalid('1234')).toBe(false)
    })
})

// The counts are drawn as a rate, and which rate has to match what the y-axis claims:
// the number and its unit are published separately (the data path, and
// detections/rate_unit that the plots' left_unit is bound to), so a change to one that
// misses the other would silently mislabel every plot.
describe('the rate the counts are drawn as', () => {
    // the range buttons, driven as the dashboard drives them
    function setRange(range) {
        const d = dash()
        d.tsRefresh = () => {}                         // the real one needs the device's series
        global.PowerMon = { setRange: () => {} }
        d.handle_dash_detection_range(range)
        clearInterval(d.tsRefreshInterval)             // handle_dash_detection_range starts one
        return d
    }

    it('says per minute over the 5-minute range, whose bins are 10 seconds', () => {
        setRange('5mins')
        expect(published['detections/rate_unit']).toBe('/min')
    })

    it('says per hour over the longer ranges', () => {
        for (const range of ['hour', 'day', 'month', 'year']) {
            setRange(range)
            expect(published['detections/rate_unit']).toBe('/hr')
        }
    })

    it('scales a single detection to the unit it just published', () => {
        // one tag heard twice 10s apart: 2 detections, and at /min over 10s bins each one
        // stands for 6 a minute. Per hour it would have drawn a spike of 360.
        const d = dash()
        const t = Date.now() - 20000
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsGotTag(ppm(1, t + 10000, '1234'))
        d.tsTagsShow()
        const total = published['detections/tags/data'].reduce((sum, row) => sum + row[1], 0)
        expect(total).toBeCloseTo(2 * 60*1000/TimeSeries.intervals[0], 6)
        expect(total).toBeCloseTo(12, 6)
    })

    it('scales the same detections differently over a wider bin', () => {
        // the day range's bins are an hour wide, so per hour IS the count
        const d = dash()
        d.ts_ix = 2
        const t = Date.now() - 60000
        d.tsGotTag(ppm(1, t, '1234'))
        d.tsGotTag(ppm(1, t + 10000, '1234'))
        d.tsTagsShow()
        const total = published['detections/tags/data'].reduce((sum, row) => sum + row[1], 0)
        expect(total).toBeCloseTo(2, 6)
    })
})
