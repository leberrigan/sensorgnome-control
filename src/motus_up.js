// motus_up - upload files to motus.org
// Copyright ©2021 Thorsten von Eicken

// FIXME: due to not having the auth fixed in the back-end we get tokens for project 460.
// When state is restored and the project is 460, the restored data is dropped to force full
// re-auth so receivers switch to a proper token once things are implemented in the back-end.
// In the meantime, the UI should show the actual project while the project returned by the
// SG server is used in uploads.

const AR = require('archiver')
const { createWriteStream } = require('fs')
const stream = require('stream')
const centra = require("./centra.js")
const Path = require('path')
const { promisify } = require('util')
const pipeline = promisify(stream.pipeline)
const { Transform } = require('node:stream')
const { createGunzip } = require('node:zlib')
const crypto = require('crypto')
const { Buffer } = require('buffer')
const fs = require('fs')

// Globals: DataFiles, Machine, Acquisition

const SERVER = 'https://motus.org'
const URL_TEST = '/data'
const URL_VERIFY = '/data/project/sgJobs'
const URL_UPLOAD = '/data/project/sgJobs'
const URL_LOGIN = '/data/login'
const URL_RECEIVERS = '/api/receivers/deployments'
const URL_TOKEN = 'https://www.sensorgnome.net/agent/token' // get a token to allow uploads
const URL_CONN = 'http://connectivitycheck.gstatic.com/generate_204' // Android connectivity check
const MAX_SIZE = 10*1024*1024 // 10MB max archive size (well, actually a little more)
const AUTH = 'cookie' // switch between cookie from sensorgnome.net and login into motus.org

// Using curl for manual testing:
// curl -v "https://motus.org/api/receivers/deployments?json=\{\"date\":\"$(date -u +%Y%m%d%H%M%S)\"\}"
//  | jq '.data[] | select(.receiverID == "SG-68B4RPI33F06")'

// https://stackoverflow.com/a/67729663/3807231
function stream2buffer(stream) {
    return new Promise((resolve, reject) => {
        const _buf = []
        stream.on("data", (chunk) => _buf.push(chunk))
        stream.on("end", () => resolve(Buffer.concat(_buf)))
        stream.on("error", (err) => reject(err))
    })
}

function buffer2sha1(buffer) {
    const sha1 = require('crypto').createHash('sha1')
    sha1.update(buffer, 'binary')
    return sha1.digest('hex')
}

//===== Filtering of Lotek pulse files

class FilterPulses extends Transform {
    fragment = ""
    constructor(opts) { super(opts) } // necessary?
    _transform(chunk, encoding, callback) {
        const data = this.fragment + chunk.toString()
        let lines = data.split('\n')
        this.fragment = lines.pop()
        for (const l of lines) {
            if (!l.startsWith('P')) this.push(l+'\n') // P lines are pulses not used in a burst
        }
        callback()
    }
    _flush(callback) {
        if (!this.fragment.startsWith('P')) this.push(this.fragment + '\n')
        callback()
    }
}

//===== functions related to authentication with Motus

function parseCookies(header) {
    let cookies = Object.fromEntries(
        header.map(c => {
            const [k,v] = c.replace(/;.*$/, '').trim().split('=')
            return [k, `${k}=${v}`]
        })
    )
    return [ cookies.JSESSIONID, cookies.session_token ]
}

// Refresh the session cookie. Makes a request to see whether the current session cookie (JSESSIONID)
// is still valid and return if it is. If it is not, attempts to get a fresh session cookie (and
// session_token) using the session token.
// Returns [ cookie, session_token ]. Returns a null cookie if no valid one can be obtained.
// Raises if there is an error.
async function refreshSession(cookie, session_token) {
    // request the top 'manage data' page, this will tell us whether the JSESSION is still valid
    console.log(`Checking Motus session at ${SERVER+URL_TEST}, cookie: ${cookie}`)
    let resp = await centra(SERVER + URL_TEST, 'GET')
        .timeout(20*1000)
        .header({ cookie: cookie })
        .send()
    if (resp.statusCode == 200) {
        console.log("Motus session is still valid")
        return [cookie, session_token]
    }
    console.log(`Motus session is invalid, status: ${resp.statusCode}`)
    if (!session_token) return [ null, session_token ] // got no basis to refresh

    // use session_token to refresh session cookie
    console.log(`Refreshing Motus session at ${SERVER+URL_LOGIN}`) //, token: ${session_token}`)
    resp = await centra(SERVER + URL_LOGIN, 'GET')
        .timeout(20*1000)
        .header({ cookie: session_token, referer: SERVER+URL_TEST })
        .send()
    if (resp.statusCode == 302 && resp.headers.location == SERVER+URL_TEST) {
        console.log("Motus session refresh successful")
        return parseCookies(resp.headers['set-cookie'])
    }
    console.log("Motus session refresh failed:", resp.statusCode, resp.headers)
    return [ null, session_token ]
}

// login to Motus. On success returns session cookie, on bad user/pass returns null,
// on error throws an exception
async function motusLogin(user, pass) {
    console.log(`Performing Motus login at ${SERVER+URL_LOGIN}, user: ${user}`)
    const resp = await centra(SERVER + URL_LOGIN, 'POST')
        .body({ login_name: user, login_password: pass }, 'form')
        .timeout(20*1000)
        .send()
    //console.log(`Motus login response: ${resp.statusCode} ${JSON.stringify(resp.headers)}`)
    if (resp.statusCode != 302) throw new Error(`Motus login error: ${resp.statusCode}`)
    if (resp.headers.location) throw new Error("bad user/pass")
    return parseCookies(resp.headers['set-cookie'])
}

// get receiver deployment info from the Motus API
async function getReceiverInfo() {
    // Motus API requests need to have a timestamp...
    const date = (new Date()).toISOString().replace(/[-:T]/g,'').replace(/\..*/,'')
    const query = JSON.stringify({date, serialNo: Machine.machineID})
    const resp = await centra(SERVER+URL_RECEIVERS, 'GET')
        .query({json: query})
        .timeout(20*1000)
        .send()
    if (resp.statusCode == 200) {
        const j = await resp.json()
        //console.log("Receiver info:", JSON.stringify(j))
        let deployment = { status: 'unknown', project: 460, name: null, antennas: [] }
        for (const r of j.data || []) {
            if (r.receiverID == Machine.machineID) {
                if (r.deploymentStatus == "active" || !deployment.project) {
                    deployment = {
                        status: r.deploymentStatus,
                        project: r.recvProjectID,
                        deployment: r.deploymentName,
                    }
                    console.log("Motus deployment info: " + JSON.stringify(deployment))
                }
            }
        }
        return deployment
    }
    throw new Error(`Unexpected status ${resp.statusCode} query: ${query}`)
}

//===== functions related to auth helpers at sensorgnome server

function sgAuthHeader() {
    const id = Machine.machineID.includes('-') ? Machine.machineID : 'SG-'+Machine.machineID
    const data = id + ":" + Machine.machineKey
    const b64 = Buffer.from(data).toString('base64')
    return { 'Authorization': `Basic ${b64}` }
}

// getToken requests a fresh session_token from the sensorgnome server
// Returns { cookie, session_token, project }. Raises if no valid token can be obtained.
async function getToken(project) {
    try {
        console.log(`Getting token at ${URL_TOKEN}`)
        const resp = await centra(URL_TOKEN, 'POST')
            .timeout(60*1000)
            .header(sgAuthHeader())
            .query({project, server: SERVER.replace(/^.*\//, '')})
            .send()
        if (resp.statusCode == 200) {
            let ss = await resp.json()
            if (!ss.cookie || !ss.session_token) throw new Error("server response is missing cookie or token")
            console.log("Got token:", ss.session_token.substring(0, 25) + "...")
            return ss
        }
        //console.log(resp)
        if (resp.statusCode == 401) throw new Error("Forgot auth header")
        const txt = await resp.text()
        console.log("Error getting session: " + resp.statusCode +" "+txt)
        throw new Error(txt||resp.statusCode)
    } catch (err) {
        //FlexDash.set('motus_login', err.message || "error")
        throw err
    }
}

//===== Uploader class

// Whether the user has turned uploads off via the dashboard. Read from the Acquisition global
// on each call (rather than cached) so a change takes effect immediately -- Acquisition.update()
// mutates the live object. Guarded with typeof/?. because motus_up is loaded by tests and tools
// that don't set up the global.
function uploadsDisabled() {
    return typeof Acquisition !== 'undefined' && !!Acquisition?.disable_uploads
}

// Node/socket error codes that mean "we couldn't talk to the server", not "the server rejected
// this data". centra rejects with the raw Node error for these, so they arrive with .code set.
const TRANSIENT_CODES = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
    'ESOCKETTIMEDOUT', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ENETDOWN', 'ENETRESET',
    'EPIPE', 'EADDRNOTAVAIL', 'EAGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
])

// Error texts/status codes that are about the link or the server's mood rather than our payload.
// 5xx and 429 are the server failing or throttling; a redirect to /login is our session expiring;
// "Timeout reached"/"Server aborted request" are centra's own transport failures.
const TRANSIENT_PATTERNS = [
    /Timeout reached/i,
    /Server aborted request/i,
    /socket hang ?up/i,
    /\bstatus (5\d\d|429)\b/,          // "Upload verify error: status 503"
    /redirect to .*\/login/i,          // session expired
    /session expired/i,
    /not connected to motus/i,
    /Receiver not registered with a project/i,
]

// Decide whether an upload failure should count against a file's retry budget.
// Returns true for failures that say nothing about the file itself -- those must NOT be counted,
// or a Motus outage or a dead cellular link would burn through every file's budget and flag a
// whole backlog of perfectly good data. Everything else (4xx, unparseable/HTML responses, errors
// reported by Motus about the archive, and local failures while building the archive) is treated
// as "the content is the problem" and does count. Walks the `cause` chain because
// performFilesUpload() re-wraps errors to prefix the archive filename.
function isTransientUploadError(e) {
    for (let err = e, depth = 0; err && depth < 10; err = err.cause, depth++) {
        if (err.code && TRANSIENT_CODES.has(err.code)) return true
        const msg = typeof err.message == 'string' ? err.message : String(err)
        if (TRANSIENT_PATTERNS.some(re => re.test(msg))) return true
    }
    return false
}

class MotusUploader {
    constructor(matron, statefile) {
        this.matron = matron
        this.statefile = statefile
        //this.active = false // whether the uploader is active
        this.session = null // session cookie
        this.state = {
            sgid: null,
            sgkey: null,
            session_token: null,
            project: null, // project ID used for uploads, session_token must be for that!
        }

        // start when the initial reading of the datafiles state is completed
        matron.once('datafile_summary', ()=> this.start()) 
    }
    
    start() {
        this.readState()
        this.uploadSoon()
        this.matron.on("datafile", () => this.uploadSoon())
        this.matron.on('dash_upload', () => this.uploadSoon())
        // wifiman.js emits "netMotus" (not "motus") when connectivity to motus.org changes;
        // trigger an upload attempt right away when it comes back, instead of waiting for the
        // next datafile rotation to pick up any backlog of unsent files
        this.matron.on('netMotus', status => { if (status == "OK") this.uploadSoon(true) })
        this.matron.on('dash_motus_creds', (data) => this.motusCreds(data).then(()=>{}))
    }

    // schedule an upload to happen "soon"
    // An underlying assumption is that that uploadSoon gets triggered about every hour by
    // the cutting of a datafile and also when connectivity to Motus is detected, thus there's no
    // explicit retry timer. (Perhaps we should have one in case of a temporary 500 error?)
    uploadSoon(force=false) {
        if (this.timer) return // already scheduled/running (ignore race condition)
        if (uploadsDisabled()) { // "Disable uploads" toggle in the dashboard's DANGER ZONE
            console.log("Motus upload: uploads are disabled, not scheduling")
            return
        }
        this.timer = setTimeout(() => {
            this.doUploadAll()
            .then(() => { this.timer = null }) // next upload will be triggered by a datafile event
            .catch(() => { this.timer = null }) // next upload will be triggered by a datafile event
        }, force ? 200 : 5000)
        return
        // // define function to perform upload
        // // This code reschedules in case of failure, commented out for now for simplicity, prob better
        // // to keep it simple and just rely on the next datafile event...
        // const sched = (delay) => setTimeout(() => {
        //     this.active = true
        //     this.timer = null
        //     this.doUploadAll()
        //         .then(() => {
        //             this.active = false // next upload will be triggered by a datafile event
        //         })
        //         .catch(e => {
        //             this.active = false
        //             this.timer = sched(10*1000) // set timer for retry FIXME: make 3700 secs
        //         }) // try again in a little over an hour
        //     }, delay)
        // // if not forced (via UI) and upload isn't already scheduled or active then schedule it
        // if (!force) {
        //     if (!this.timer && !this.active) this.timer = sched(20*1000)
        // // if forced and not already running then schedule it (almost) immediately
        // } else if (!this.active) {
        //     if (this.timer) clearTimeout(this.timer)
        //     this.timer = sched(200)
        // }
    }

    // helper function to perform uploads until there's nothing left (or an error occurs)
    async doUploadAll() {
        while (await this.doUpload()) {}
    }

    // perform an upload to motus.org, returns true if there's more to do, false if done.
    async doUpload() {
        // Re-checked on every iteration of doUploadAll()'s loop, not just when the upload was
        // scheduled, so flipping the toggle off stops an in-progress run after the current
        // archive instead of letting a long backlog keep going.
        if (uploadsDisabled()) {
            console.log("Motus upload: uploads are disabled, skipping")
            return false
        }
        let {date, files} = DataFiles.uploadList()
        // files is [path, size, unix_timestamp]
        if (!files) {
            console.log("Motus upload: no files to upload")
            return false
        }
        if (WifiMan.motus_status != "OK") {
            console.log("Motus upload: not connected to motus.org")
            throw new Error("not connected to motus.org")
        }

        console.log(`Starting Motus upload of ${files.length} files`)
        let phase
        const now = p => { phase = p; this.matron.emit('motusUploadResult', {status:p, info:null}) }

        now("starting")
        try {
            // if we don't know our project ID we need to find out from the motus API
            if (!this.state.project) {
                const deployment = await getReceiverInfo()
                this.matron.emit('motusRecv', deployment)
                if (!deployment.project) throw new Error("Receiver not registered with a project")
                this.state.project = deployment.project
                this.writeState()
            }

            now("authenticating")
            // check whether we have a valid session or whether we need to auth
            let st = this.state.session_token
            if (this.session || st) [this.session, st] = await refreshSession(this.session, st)
            if (!this.session) {
                now("logging in")
                // see whether the server has creds for us...
                const resp = await getToken(this.state.project)
                this.session = resp.cookie
                st = resp.session_token
                if (resp.project) this.state.project = resp.project // allow server to force project
            }
            // save the session_token if it has changed
            if (this.state.session_token != st) {
                this.state.session_token = st
                this.writeState()
            }
            now("uploading")
            const upload_info = await this.performFilesUpload(files)
            DataFiles.updateUpDownDate('uploaded', files.map(f=>f[0]), upload_info)
            this.matron.emit('motusUploadResult', {status: "OK", info: null})
            return true
        } catch(e) {
            const info = `Upload failed while ${phase} with error: ${e.stack}`
            console.log(info)
            // Count the failure against the files, but only if we got as far as actually sending
            // this archive and the failure wasn't a transport/server-side problem. Failures in
            // the earlier phases (project lookup, auth) are station-level and aren't this
            // archive's fault, so `phase == "uploading"` is the gate. After
            // MAX_UPLOAD_ATTEMPTS the files drop out of uploadList() and the queue moves on.
            if (phase == "uploading" && !isTransientUploadError(e)) {
                const n = DataFiles.uploadFailed(files.map(f => f[0]))
                if (n > 0) console.log(`Motus upload: ${n} file(s) flagged as un-uploadable`)
            } else {
                console.log(`Motus upload: not counting this failure against the files ` +
                            `(phase=${phase}, transient=${isTransientUploadError(e)})`)
            }
            this.matron.emit('motusUploadResult', { status: "FAILED", info })
            if (this.session) this.session = "invalidated" // force token refresh
            throw e
        }
    }

    // perform an upload of the given files. Assumes we're already logged in (this.session has cookie).
    // Returns upload info if successful, null if duplicate, throws otherwise.
    async performFilesUpload(files) {
        let filename
        try {
            // start by getting the archive and its SHA1
            const { archive, sha1 } = await this.archive_sha1(files)
            // we need a filename for the archive, use the date of the first file plus a part of the sha1
            const date = (new Date(files[0][2]*1000)).toISOString().replace(/-/g, '').replace(/T.*/, "")
            filename = `${Machine.machineID}-${date}-${sha1.substr(0,8)}.zip`
            console.log(`Motus upload starting for ${filename} with ${files.length} files`)
            //console.log(`***** computed SHA1: ${sha1}`)
            // issue de-duplication verification request
            const [proceed, info] = await this.verify_archive(sha1, filename)
            if (!proceed) {
                console.log("Files have already been uploaded:", info)
                return info
            }
            const filePartName = info
            console.log(`Motus upload filePartName: ${filePartName}`)
            // upload the archive
            await this.upload_archive(archive, filePartName)
            // finalize the upload
            const uploadInfo = await this.upload_finalize(filename, filePartName)
            const fileList = files.map(f => f[0]).join('\n')
            console.log(`*** Motus upload ${filename} complete, JobID: ${uploadInfo.jobid}, files:\n${fileList}`)
            return uploadInfo
        } catch(e) {
            // Keep the original around as `cause` (and copy .code up) so isTransientUploadError()
            // can still tell a socket failure from a rejected archive after this re-wrap.
            const wrapped = new Error(`${filename}: ${e.message}`, { cause: e })
            if (e?.code) wrapped.code = e.code
            throw wrapped
        }
    }

    // // test connectivity to motus and return the login URL if reachable. Throws otherwise.
    // async test_motus_connectivity() {
    //     try {
    //         const resp = await centra(SERVER+URL_TEST, 'GET')
    //             .timeout(20*1000)
    //             .send()
    //         if (resp.statusCode == 302) { // redirect to login
    //             return resp.headers.location
    //         }
    //         throw new Error(`Motus conn check got unexpected response code: ${resp.statusCode}`)
    //     } catch (e) {
    //         throw new Error(`Motus conn check cannot reach ${SERVER}: ${e.message}`)
    //     }
    // }

    // consume the provided file iterator until the archive max size is exceeded and return
    // the set of files that were consumed, plus true if the iterator is exhausted
    file_chunk(file_iter) {
        let size_sum = 0
        const files = []
        for (const [file, size, date] of file_iter) {
            size_sum += size
            files.push([file, size, date])
            if (size_sum > MAX_SIZE) return [files, false]
        }
        return [files, true] // signal that iterator is done
    }

    // return a readable stream that contains the archive
    // Lotek "-all.txt"/"-all.txt.gz" files are filtered to remove raw pulses not used by bursts.
    // If a dongle was attached but burstfinder found no bursts (and no S/G/C metadata lines
    // happened either) that filtering can leave nothing at all, in which case the file is skipped
    // instead of adding a pointless empty entry to the archive.
    async startArchiveStream(files) {
        let archive = AR('zip', { zlib: { level: 7 } }) // we're putting uncompressed data in
        for (const [f, sz, d] of files) {
            if (!fs.existsSync(f)) { console.log(`OOPS: file ${f} missing`); continue }
            const p = f.split('/')
            const name = (p.length > 2 ? p.slice(p.length-2) : p).join('/')
            // the following special treatment of Lotek files should really be driven by some flag
            if (name.endsWith("-all.txt") || name.endsWith("-all.txt.gz")) {
                const isGz = name.endsWith(".gz")
                const freader = fs.createReadStream(f)
                const filter = new FilterPulses()
                const filtered = isGz ? stream.compose(freader, createGunzip(), filter)
                                       : stream.compose(freader, filter)
                let buf
                try {
                    buf = await stream2buffer(filtered)
                } catch (e) {
                    archive.emit('error', e)
                    continue
                }
                if (buf.toString().trim() === "") continue // nothing but pulses, not worth uploading
                archive.append(buf, { name: name, date: new Date(d*1000) })
            } else {
                // add file as-is, e.g. CTT tag file
                archive.file(f, { name: name, date: new Date(d*1000) })
            }
        }
        archive.finalize()
        return archive

        // original version where we just added files to the archive
        // let archive = AR('zip', { zlib: { level: 1 } }) // we're putting .gz files in...
        // for (const [f, sz, d] of files) {
        //     const p = f.split('/')
        //     const name = (p.length > 2 ? p.slice(p.length-2) : p).join('/')
        //     archive.file(f, { name: name, date: new Date(d*1000) })
        // }
        // archive.finalize()
        // return archive
    }

    // produce an archive from the files and compute its SHA1, return archive and sha1
    async archive_sha1(files) {
        // start archive streaming
        const arstream = await this.startArchiveStream(files)
        let error = null
        arstream.on('error', (msg) => { if (!error) error = new Error(msg) })
        // load into buffer and get sha1
        const archive = await stream2buffer(arstream)
        if (error) throw error
        const sha1 = buffer2sha1(archive)
        // that's it...
        console.log(`SHA1: ${sha1}, length: ${archive.length}`)
        return { archive, sha1 }
    }

    // dump the archive to a file (mostly for troubleshooting/testing purposes)
    async dump_archive(files, dest) {
        // start archive streaming
        const archive = await this.startArchiveStream(files)
        let error = null
        archive.on('error', (msg) => { if (!error) error = new Error(msg) })
        // pipe into write stream
        const out = new createWriteStream(dest)
        await pipeline(archive, out)
        // that's it...
        if (error) throw error
        // apparently pipeline doesn't call end?
        await new Promise((res,rej)=>{out.end(undefined, undefined, ()=>res())})
    }

    // make a request to motus.org to validate the proposed archive, this is just a "quick"
    // de-duplicate test to make sure this archive hasn't been uploaded already
    // If the upload is to proceed returns true and the "filePartName"; if it's a duplicate
    // returns false and the uploadInfo, if the request errors it throws.
    async verify_archive(archive_sha1, filename) {
        const t0 = Date.now()
        const resp = await centra(SERVER + URL_VERIFY)
            .query({ projectID: this.state.project, verifyHash: archive_sha1, fileName: filename })
            .header({ cookie: this.session })
            .timeout(300*1000)
            .send()
        //console.log("Verify request completed in", Date.now() - t0, "ms")
        if (resp.statusCode == 200) {
            const txt = await resp.text()
            if (txt.trim().startsWith('<'))  throw new Error(`Upload verify got HTML response: ${txt.slice(0,20)}...`)
            const j = JSON.parse(txt)
            //console.log("Upload verify response:", txt)
            if ("filePartName" in j) return [ true, j.filePartName]
            if (j.error) throw new Error(`Upload verify error: ${j.error}`)
            if (j.msg) console.log(`Upload verify: ${j.msg.replace(/[\n\r]/sg, " ")}`)
            // parse prior upload info from msg: "This file has already been uploaded by Thorsten
            // von Eicken\r\n(2021-12-22 05:43:24; jobID: 11412821)"
            const mm = j.msg.match(/\((20[-0-9]{8}) ([:0-9]{8}); *jobID: ([0-9]+)\)/s)
            if (mm && mm.length == 4) {
                const date = Math.trunc((new Date(`${mm[1]}T${mm[2]}Z`)).getTime()/1000)
                return [ false, { jobid: mm[3], date } ]
            }
            throw new Error(`Upload verify result unparseable: ${j.msg}`)
        }
        if (resp.statusCode == 302) {
            let txt = "Upload verify got redirect to " + resp.headers.location
            if (resp.headers.location.startsWith('/login')) txt += " -- session expired?"
            if (resp.headers.location.startsWith('/data')) {
                txt += ` -- got upload permission for project ${this.state.project}?`
            }
            throw new Error(txt)
        }
        throw new Error(`Upload verify error: status ${resp.statusCode}`)
    }

    // Perform a POST to motus.org to upload an archive with the provided files.
    // Returns the filePartName if successful. Throws otherwise.
    async upload_archive(archive, filePartName) {
        // fs.writeFileSync("/tmp/upload.zip", archive)
        // throw new Error("Please find upload in /tmp!")
        // start the request
        const t0 = Date.now()
        const resp = await centra(SERVER + URL_UPLOAD, 'POST')
            .query({ projectID: this.state.project, filePartName, action: "start" })
            .header({ cookie: this.session, 'Content-Type': 'application/zip' })
            .timeout(300*1000) // FIXME: may need to calculate based on archive size
            .body(archive)
            .send()
        console.log("Motus upload completed in", Date.now() - t0, "ms")
        const txt = await resp.text()
        if (resp.statusCode == 200) {
            if (txt.startsWith('<')) throw new Error(`Motus upload got non-json response`)
            const j = JSON.parse(txt)
            //console.log("Motus upload response:", JSON.stringify(j))
            if ("fileName" in j) return j.fileName
            throw new Error("Motus upload failed: " + j.error)
        }
        throw new Error(`Motus upload error: status ${resp.statusCode}`)
    }

    // Perform a GET (sic) request to Motus to "transfer" the uploaded file to "sg processing".
    // Returns the JobID if successful. Throws otherwise.
    async upload_finalize(localFileName, filePartName) {
        const resp = await centra(SERVER + URL_UPLOAD, "GET")
          .query({ projectID: this.state.project, localFileName, filePartName, action: "transfer" })
          .header({ cookie: this.session })
          .timeout(300 * 1000)
          .send()
        const txt = await resp.text()
        if (resp.statusCode == 200) {
            if (txt.startsWith('<')) throw new Error(`Motus upload finalize got non-json response`)
            const j = JSON.parse(txt)
            //console.log("Motus upload finalize response:", JSON.stringify(j))
            if ("error" in j) throw new Error("Motus upload finalize failed: " + j.error)
            // we get an abomination back: {"msg":"Preliminary processing of your file has occurred:
            // Job ID: 11412766; new path: &#47;sgm&#47;uploads&#47;&#47;27319&#47;27319_2021-12-22T05-36-42.713_foo.zip"}
            const mm = j.msg.match(/Job ID: (\d+);.*_(20[-0-9]{8}T)([-0-9]{8})\./)
            if (mm && mm.length == 4) {
                const date = Math.trunc((new Date(`${mm[2]}${mm[3].replace(/-/g,':')}Z`)).getTime()/1000)
                return { jobid: mm[1], date }
            }
            throw new Error(`Motus upload finalize result unparseable: ${j.msg}`)
        }
        throw new Error(`Motus upload finalize error: status ${resp.statusCode}`)
    }

    // read the state file
    readState() {
        try {
            let data = fs.readFileSync(this.statefile)
            data = JSON.parse(data)
            if (typeof data != 'object') return
            if (data.sgid == Machine.machineID && data.sgkey == Machine.machineKey) {
                if (data.project != 460) this.state = data // force re-auth 'til back-end fixed
            }
        } catch (e) {
            if (e.code == 'ENOENT') return
            console.log("Error reading state file", this.stateFile, e)
            return {}
        }
    }

    // write the state file
    writeState() {
        try {
            fs.writeFileSync(this.statefile, JSON.stringify(this.state))
        } catch (e) {
            console.log("Error writing state file", this.stateFile, e)
        }
    }

    // receive motus creds entered by user into UI and log in to obtain session_token
    async motusCreds(data) {
        console.log(`Motus credentials:`, data)
        if (data.user && data.password) {
            FlexDash.set('motus_login', {status: "checking...", info:null})
            try {
                const [cookie, session_token] = await motusLogin(data.user.trim(), data.password.trim())
                this.session = cookie
                this.state.session_token = session_token
                this.writeState()
                FlexDash.set('motus_login', {status: "ok", info: null})
            } catch (e) {
                if (e.message.startsWith('bad'))
                    FlexDash.set('motus_login', {status: e.message, info: null})
                else
                    FlexDash.set('motus_login', {status: "error", info: e.message})
            }
        } else {
            FlexDash.set('motus_login', {status: "incomplete", info: null})
        }
    }
}

module.exports = { MotusUploader }
