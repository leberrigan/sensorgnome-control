const { estimateBurstInterval, WINDOW_MS, MIN_GAP_MS, MAX_INTERVAL_MS }
    = require('ppminterval.js')

// Times are milliseconds, as they are in the dashboard's detection buffer. T0 is
// arbitrary: only the gaps between detections matter, never the absolute time.
const T0 = 1700000000000

// The times a tag would be heard at if it burst every `bi` ms and every burst named in
// `bursts` was heard, counting the first burst as 0. Lets a case say which bursts the
// station caught rather than spelling out timestamps. `jitter` displaces each burst by
// up to that many ms, from a fixed sequence so that a run is reproducible -- real timing
// slop is scattered like this, and a regular pattern of it would be a kinder test than
// reality (it would also be a harsher one for the median fit, which a repeated extreme
// pulls off centre).
function heard(bi, bursts, jitter = 0) {
    let seed = 20261203
    const rnd = () => (seed = (seed*1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
    return bursts.map(b => T0 + b*bi + (jitter ? (rnd()*2 - 1)*jitter : 0))
}

// A tag's interval, however many of its bursts were heard, is what the detections pin
// down to within a few percent.
function expectInterval(times, secs) {
    const got = estimateBurstInterval(times)
    expect(got).not.toBeNull()
    expect(got).toBeCloseTo(secs, 1)
}

// Where the timings genuinely leave the interval ambiguous, what comes back is a whole
// multiple of the real one: the station never heard two consecutive bursts, so nothing
// rules the multiple out. The tag is still told apart from a one-off detection, which is
// what the toggle it feeds turns on.
function expectMultipleOf(times, secs) {
    const got = estimateBurstInterval(times)
    expect(got).not.toBeNull()
    const ratio = got / secs
    expect(Math.abs(ratio - Math.round(ratio))).toBeLessThan(0.05)
    expect(Math.round(ratio)).toBeGreaterThanOrEqual(1)
}

describe('estimateBurstInterval', () => {
    describe('what it measures', () => {
        it('has nothing to go on from a single detection', () => {
            expect(estimateBurstInterval([T0])).toBeNull()
            expect(estimateBurstInterval([])).toBeNull()
        })

        it('measures the interval from two consecutive bursts', () => {
            expectInterval(heard(19900, [0, 1]), 19.9)
        })

        it('measures the interval from a clean run of bursts', () => {
            expectInterval(heard(5100, [0,1,2,3,4,5,6,7,8,9]), 5.1)
        })

        it('measures intervals across the range a tag can be built with', () => {
            expectInterval(heard(2100, [0,1,2,3,4]), 2.1)
            expectInterval(heard(19900, [0,1,2]), 19.9)
            expectInterval(heard(MAX_INTERVAL_MS, [0,1,2]), MAX_INTERVAL_MS/1000)
        })

        it('measures a tag at the top of the range through timing slop', () => {
            // refitting can carry a candidate that started under the cap past it, and a
            // 40.1s tag must stay measurable when it does
            expectInterval(heard(MAX_INTERVAL_MS, [0,1,2,3,4], 100), MAX_INTERVAL_MS/1000)
        })

        it('folds gaps that span missed bursts back onto the interval', () => {
            // heard on bursts 0, 3, 5 and 6: gaps of 3, 2 and 1 intervals
            expectInterval(heard(20000, [0, 3, 5, 6]), 20.0)
        })

        it('recovers the interval when no two bursts heard were consecutive', () => {
            // gaps of 2, 3, 2 and 5 intervals -- no gap is a single burst wide, but
            // their burst counts share no factor, so only one interval explains them all
            expectInterval(heard(20000, [0, 2, 5, 7, 12]), 20.0)
            expectInterval(heard(7000, [0, 3, 8]), 7.0)
        })

        it('stays accurate when most bursts are missed', () => {
            // 11 of 30 bursts heard, including some consecutive pairs
            expectInterval(heard(19900, [0,1,4,5,9,12,13,18,19,24,29], 10), 19.9)
        })
    })

    describe('timing slop', () => {
        it('is not thrown off by slop a station would really see', () => {
            expectInterval(heard(11000, [0,1,2,3,4,5], 40), 11.0)
            expectInterval(heard(2100, [0,1,2,3,4,5,6,7], 30), 2.1)
            expectInterval(heard(19900, [0,1,2,3,4,5,6], 100), 19.9)
        })

        it('tolerates slop across gaps that span several bursts', () => {
            expectInterval(heard(19900, [0,2,3,6,7,9,13], 80), 19.9)
        })

        it('allows for a share of the gaps missing, not just one', () => {
            // a faint tag: a third of its bursts lost and a tenth of a second of slop.
            // Demanding that all but one gap fit leaves tags like this unmeasured.
            expectInterval(heard(19900, [0,1,3,4,5,7,9,10,12,13,15,18], 100), 19.9)
        })

        it('reports nothing rather than a wrong interval when slop swamps the signal', () => {
            // half-second slop on a 2.1s interval: the gaps no longer say what the
            // interval is, and silence is the right answer
            const got = estimateBurstInterval(heard(2100, [0,1,2,3,4,5,6,7,8], 500))
            if (got !== null) expect(got).toBeCloseTo(2.1, 0)
        })
    })

    describe('the longest interval a tag can be built with', () => {
        it('never reports an interval past it', () => {
            // whatever the detections look like, a longer answer cannot be a real tag
            const runs = [
                [T0, T0 + 50000],                          // one wide gap
                [T0, T0 + 120000, T0 + 240000],            // a run of wide gaps
                [T0, T0 + WINDOW_MS - 1000],               // as wide as the window allows
                heard(19900, [0, 10, 12]),                 // the ambiguous sparse case
                [T0, T0 + 41000],                          // just past the cap
            ]
            for (const times of runs) {
                const got = estimateBurstInterval(times)
                if (got !== null) expect(got*1000).toBeLessThanOrEqual(MAX_INTERVAL_MS + 150)
            }
        })

        it('folds a gap too wide to be one interval onto one that could be', () => {
            // 50s apart cannot be a tag's interval, so two bursts of a 25s one is the
            // longest reading left
            expectInterval([T0, T0 + 50000], 25.0)
        })

        it('rules out a doubling that the timings alone would have preferred', () => {
            // bursts 0, 10 and 12 of a 29.9s tag: twice that explains the gaps as 5 and 1
            // bursts just as exactly, and without the cap that is what came back, since it
            // is the longer reading. 59.8s is not a tag, so the real interval is left.
            expectInterval(heard(29900, [0, 10, 12]), 29.9)
        })

        it('measures a tag at the very top of the range, slop and all', () => {
            // a 40.1s tag's gap carries timing slop like any other, so half the time the
            // only gap there is reads as slightly MORE than the longest interval a tag is
            // built with. Reading the cap strictly there would halve a real tag's
            // interval, so the first candidate tried is allowed the same slop as a fit.
            expectInterval([T0, T0 + 40130], 40.13)
            expectInterval(heard(40100, [0, 1, 2], 40), 40.1)
        })

        it('still reports a multiple that is itself a plausible interval', () => {
            // the same shape at 5.1s: 25.5s is within the range a tag can be built with,
            // so nothing here rules it out and the longer reading stands
            const got = estimateBurstInterval(heard(5100, [0, 10, 12]))
            expect(got).not.toBeNull()
            const ratio = got / 5.1
            expect(Math.abs(ratio - Math.round(ratio))).toBeLessThan(0.05)
        })
    })

    describe('what it will not report', () => {
        it('ignores gaps outside the range it can measure', () => {
            // wider than the window: nothing says these are the same tag repeating
            expect(estimateBurstInterval([T0, T0 + WINDOW_MS + 1000])).toBeNull()
            // narrower than the floor: one burst heard twice, not two bursts
            expect(estimateBurstInterval([T0, T0 + MIN_GAP_MS - 1])).toBeNull()
        })

        it('never reports an interval below the floor it can resolve', () => {
            for (const bi of [1200, 1500, 2100]) {
                const got = estimateBurstInterval(heard(bi, [0,1,2,3,4,5], 20))
                if (got !== null) expect(got*1000).toBeGreaterThanOrEqual(MIN_GAP_MS)
            }
        })

        it('treats one burst heard on two ports as a single detection', () => {
            // the same burst reported 30ms apart must not read as a 0.03s interval
            expectInterval([T0, T0 + 30, T0 + 19900, T0 + 19930], 19.9)
        })

        it('reports nothing when the detections agree on no interval', () => {
            // three detections whose spacings no interval above the floor explains
            expect(estimateBurstInterval([T0, T0 + 3000, T0 + 7300, T0 + 9100])).toBeNull()
        })
    })

    // The cases below are not failures to be fixed but limits of what the times a tag was
    // heard at can say. They are written down because the interval reaches a label the
    // user reads, and because a change that quietly made any of them worse would be a
    // regression.
    describe('limits of what the timings can say', () => {
        it('reports a whole multiple when no single-burst gap pins the interval down', () => {
            // bursts 0, 10 and 12 of a 19.9s tag: twice that interval explains the gaps
            // as 5 and 1 bursts just as exactly
            expectMultipleOf(heard(19900, [0, 10, 12]), 19.9)
        })

        it('settles on the real interval once consecutive bursts are heard', () => {
            // the case above, plus burst 11: now a single-burst gap rules the multiple out
            expectInterval(heard(19900, [0, 10, 11, 12]), 19.9)
        })

        it('takes two detections at their word, since that is all there is', () => {
            // two detections of one id inside the window are what the hide-invalid
            // toggle counts as corroboration, and their gap is the only interval they
            // can imply -- whether or not bursts were missed in between
            expectInterval([T0, T0 + 12345], 12.345)
        })

        it('may report a sub-multiple when a detection of another tag lands in the run', () => {
            // a stray detection carrying this tag's id splits one gap in two, and half
            // the interval then explains both halves as well as the real interval
            // explains the rest. The tag is still measured, so it still counts as
            // corroborated; only the interval on its label may read short.
            const times = [...heard(5100, [0,1,2]), T0 + 17800, ...heard(5100, [4])]
            const got = estimateBurstInterval(times)
            expect(got).not.toBeNull()
            const ratio = 5.1 / got
            expect(Math.abs(ratio - Math.round(ratio))).toBeLessThan(0.05)
        })
    })
})
