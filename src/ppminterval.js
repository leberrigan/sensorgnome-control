// ppminterval - measure the burst interval of a PPM (Lotek) coded tag from the times it
// was heard, which is the only thing about a PPM detection a station can check for itself.
// Copyright (c)2026 Sensorgnome, see LICENSE
//
// A coded tag repeats its burst at a fixed interval. An FSK receiver checks the CRC the
// tag embeds in its ID and reports the verdict in the detection record, but a PPM
// detection carries nothing that can be checked on its own: a single hit may as well have
// been noise. Hearing the same manufacturer ID more than once at a spacing that holds up
// is what corroborates it, and the spacing is the tag's burst interval.
//
// find_tags already knows the interval for tags in the tag database and writes it into the
// ID it reports (proj#id@freq:interval); burstfinder reports a bare manufacturer ID, so
// for those it has to be measured, which is what this module does.

// How far back detections of one tag are paired up: a gap wider than this is not treated
// as the same tag repeating. Gaps up to this wide are still useful, because one spans a
// whole number of bursts and folds back onto the interval.
const WINDOW_MS = 10*60*1000
// Detections closer together than this are one burst heard twice -- on a second port, or
// reported twice -- rather than two bursts, so also the shortest interval resolvable.
const MIN_GAP_MS = 1000
// The longest burst interval a coded tag is built with: 40.1 s is the top of Lotek's
// range. Nothing longer can be a real interval, so a candidate above it is not a possible
// answer and is left out of the search entirely rather than reported and disbelieved. That
// is a help and not just a limit: where the timings alone would leave a whole multiple of
// the interval as the longest explanation, the multiple is often past this and the real
// interval is what remains. It bounds only measured intervals -- an interval find_tags
// takes from the tag database is reported as the database gives it.
const MAX_INTERVAL_MS = 40100

// How far a gap between two detections may miss a whole number of bursts by: a fixed
// allowance plus a share for each burst the gap reaches across, which is the rule
// find_tags applies to its own burst slop (Tag_Finder.cpp: 10ms and 1ms per burst). The
// allowances here are several times looser, because these gaps are paired up from
// burstfinder timestamps minutes apart rather than from bursts find_tags has already
// aligned pulse by pulse. Being generous is the safe direction: too tight and a real tag's
// gaps fit none of the candidate intervals until a wrong one with denser multiples comes
// up, which reports an interval that is confidently wrong instead of none at all. It
// cannot be generous enough to accept a candidate that is too long, because a gap an odd
// number of bursts wide then lands half an interval away -- seconds, not milliseconds --
// and SLOP_FRACTION keeps the allowance well short of that however many bursts a gap
// reaches across.
const SLOP_MS = 150
const SLOP_PER_BURST_MS = 5
const SLOP_FRACTION = 0.4   // never allow more than this much of the interval itself


// Best estimate of a burst interval in seconds from the times a tag was heard, or null
// if those times do not agree on one. Every gap between two detections spans a whole
// number of bursts, so the interval divides the shortest gap: the candidates are that
// gap over one, over two, over three and so on, between the longest interval a tag is
// built with and the shortest worth resolving at all. Each candidate is fitted to all the gaps (fitInterval) and the
// one that explains them best wins, "best" being measured as a fraction of the
// candidate itself. That normalisation is what makes the choice sound: a candidate half
// or a third of the real interval fits exactly as closely in milliseconds, since the
// gaps are whole multiples of it too, but it has to explain the same error with a
// smaller interval, so it always scores worse. A candidate that is not a whole fraction
// of the real interval cannot explain the gaps at all.
//   One limit is worth knowing about when reading the interval off a label. What this
// returns is the longest interval that is consistent with what was actually heard and
// that a tag could be built with, and when the station never once hears two consecutive
// bursts -- a weak tag, or an interval so long that only a handful of bursts fall inside
// the window -- that may be a whole multiple of the tag's real interval, because nothing
// in the timings rules the multiple out. Only a multiple that is itself a plausible
// interval survives the cap, so the doubling of a tag past half the range cannot. It
// settles onto the real interval as soon as two bursts in a row are heard, and the
// estimate is redone on every detection, so it corrects itself rather than sticking.
// Either way the tag is correctly told apart from a one-off detection, which is what
// the hide-invalid toggle turns on.
function estimateBurstInterval(times) {
    const gaps = []
    for (let i = 1; i < times.length; i++) {
        const gap = times[i] - times[i-1]
        if (gap >= MIN_GAP_MS && gap <= WINDOW_MS) gaps.push(gap)
    }
    if (gaps.length == 0) return null
    const shortest = Math.min(...gaps)

    // Start the ladder at the first candidate that could be a real burst interval rather
    // than at the shortest gap itself, which for a tag heard only now and then spans
    // several bursts and so is longer than any interval a tag is built with.
    let best = null
    // with the same slop the fit is allowed, so that a tag at the top of the range whose
    // shortest gap happens to land above the cap is not halved for it
    const kFirst = Math.max(1, Math.ceil(shortest / (MAX_INTERVAL_MS + SLOP_MS)))
    for (let k = kFirst; k * MIN_GAP_MS <= shortest; k++) {
        const fit = fitInterval(gaps, shortest / k)
        if (!fit) continue
        // Refitting can carry a candidate that started under the cap past it; a tag right
        // at the top of the range must still be measurable, so allow the refit the same
        // slop a single gap gets.
        if (fit.bi > MAX_INTERVAL_MS + SLOP_MS) continue
        // Scored against the interval it proposes, so that a sub-multiple cannot tie:
        // it misses the gaps by the same number of milliseconds but has a smaller
        // interval to blame them on. Ties go to the first candidate tried, which is the
        // longest, for the same reason. The score is the median miss rather than the
        // worst one so that a single detection that is not this tag cannot decide which
        // interval wins -- it would otherwise favour halving the interval, since that
        // puts the stray detection near a multiple again.
        const score = fit.misfit / fit.bi
        if (!best || score < best.score) best = { ...fit, score }
    }
    if (!best) return null

    // Having picked the interval that fits best, decide whether it fits well enough to
    // be worth reporting. Each gap has to land within the slop allowed for the number of
    // bursts it reaches across, and enough of them have to land there: with only a
    // couple of gaps to go on every one must fit, and beyond that a share may miss --
    // those are the detections the median score already refused to be swayed by.
    // Allowing a share rather than a single miss matters because the misses are not rare
    // once a tag is faint: at a tenth of a second of timing slop with a third of its
    // bursts lost, insisting on all but one of the gaps leaves a quarter of real tags
    // unmeasured, where a share of them measures all but a few percent, and reports no
    // more wrong intervals for it.
    let missed = 0
    for (let i = 0; i < gaps.length; i++) {
        const n = best.ns[i]
        const slop = Math.min(SLOP_MS + SLOP_PER_BURST_MS * (n-1),
            SLOP_FRACTION * best.bi)
        if (Math.abs(gaps[i] - n*best.bi) > slop) missed++
    }
    if (missed > allowedMisses(gaps.length)) return null
    return best.bi / 1000
}


// How many of the gaps may miss their multiple and the interval still be reported. None
// may while there are too few gaps to tell which is the odd one out; past that it scales
// with the number of gaps, since each detection that is not this tag's spoils the two
// gaps it sits between.
function allowedMisses(nGaps) {
    return nGaps > 2 ? Math.max(1, Math.round(nGaps / 3)) : 0
}


// The middle value of a list, used instead of the mean wherever one detection that does
// not belong to the tag would otherwise drag the result.
function median(values) {
    const v = [...values].sort((a, b) => a - b)
    const mid = v.length >> 1
    return v.length % 2 ? v[mid] : (v[mid-1] + v[mid]) / 2
}


// Fit one candidate interval to the gaps: work out how many bursts each gap spans, then
// re-derive the interval from what each gap implies on its own, and repeat until the
// burst counts settle. Re-deriving matters because the candidate starts out anchored to
// the shortest gap, which carries its own share of timing slop and so biases the
// interval low; a few passes replace it with the interval the whole window agrees on.
// Returns that interval, the burst count per gap, and the median amount by which a gap
// misses its multiple -- or null if the candidate puts less than one burst in some gap.
function fitInterval(gaps, bi) {
    let ns = null
    for (let pass = 0; pass < 5; pass++) {
        const next = gaps.map(gap => Math.round(gap / bi))
        if (next.some(n => n < 1)) return null
        if (ns && next.every((n, i) => n === ns[i])) break
        ns = next
        bi = median(gaps.map((gap, i) => gap / ns[i]))
    }
    const resid = gaps.map((gap, i) => Math.abs(gap - ns[i]*bi))
    return { bi, ns, misfit: median(resid) }
}

module.exports = { estimateBurstInterval, WINDOW_MS, MIN_GAP_MS, MAX_INTERVAL_MS }
