// Reads the zappi (wallbox) from the myenergi cloud and writes to InfluxDB. It never sends commands to the zappi.
// Copy of the ioBroker script "influxdb_export_zappi". Only difference: the InfluxDB token is replaced by a placeholder.
// Serial number of the hub and API key come from env_files/myenergi.env. Never log them.
const axios = require('axios').default;
const crypto = require('crypto');
const env = require('process').env;

const influxDbInstance = 'influxdb.0';
const token = '<influxdb token>';
const measurement = 'power';
const liveBucket = 'smarthome';
const historyBucket = 'smarthome-history';

const director = 'director.myenergi.net';
const maxAgeMinutes = 5; // older live values are not written
const minute = 60 * 1000;
const windowLength = 15 * minute;
const minGap = 5; // from this number of missing minutes on, the session counter is used instead of the mean

const plugStates = { A: 0, B1: 1, B2: 2, C1: 3, C2: 4, F: 9 };
const energyFields = ['h1d', 'h2d', 'h3d', 'h1b', 'h2b', 'h3b']; // joules per minute, missing when 0

const user = env.MYENERGI_HUB_SERIAL;
const password = env.MYENERGI_API_KEY;

let server = director;
let influx;
let zappiSerial;
let firstHistoryRun = true;
const failed = {};
const running = {};

// ---------- myenergi ----------

const md5 = text => crypto.createHash('md5').update(text).digest('hex');

function digestHeader(challenge, path) {
    const get = key => (challenge.match(new RegExp(`(?:^|[\\s,])${key}="?([^",]+)"?`, 'i')) || [])[1];
    const realm = get('realm');
    const nonce = get('nonce');
    const opaque = get('opaque');
    const cnonce = crypto.randomBytes(8).toString('hex');
    const nc = '00000001';
    const ha1 = md5(`${user}:${realm}:${password}`);
    const ha2 = md5(`GET:${path}`);
    const response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
    return `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${path}", qop=auth, nc=${nc}, ` +
        `cnonce="${cnonce}", response="${response}"` + (opaque ? `, opaque="${opaque}"` : '');
}

async function request(path) {
    const url = `https://${server}${path}`;
    const options = { timeout: 20000, maxRedirects: 0, validateStatus: () => true };
    let res = await axios.get(url, options);
    const challenge = res.headers['www-authenticate'];
    if (res.status === 401 && challenge) {
        res = await axios.get(url, { ...options, headers: { Authorization: digestHeader(challenge, path) } });
    }
    // The director names the server for all further requests
    const asn = res.headers['x_myenergi-asn'];
    if (asn && /^[\w-]+\.myenergi\.net$/.test(asn)) {
        server = asn;
    }
    if (res.status !== 200) {
        throw new Error(`HTTP status ${res.status}`);
    }
    return res.data;
}

async function myenergi(path) {
    try {
        return await request(path);
    } catch (err) {
        server = director; // the assigned server may have changed
        throw err;
    }
}

// ---------- InfluxDB ----------

async function write(bucket, lines, precision) {
    try {
        await axios.post(`${influx.url}/api/v2/write?bucket=${bucket}&org=${influx.org}&precision=${precision}`, lines.join('\n'), {
            timeout: 20000,
            headers: { 'Content-Type': 'text/plain', 'Authorization': `Token ${token}` },
        });
    } catch (err) {
        throw new Error(`InfluxDB: ${err.message}`);
    }
}

// ---------- live values ----------

async function exportLive() {
    const data = await myenergi('/cgi-jstatus-Z');
    const zappi = data && data.zappi && data.zappi[0];
    if (!zappi) {
        throw new Error('no zappi in the answer');
    }
    zappiSerial = zappi.sno;

    // dat = DD-MM-YYYY, tim = HH:MM:SS, both UTC
    const [day, month, year] = zappi.dat.split('-');
    const age = (Date.now() - Date.parse(`${year}-${month}-${day}T${zappi.tim}Z`)) / minute;
    if (!(age < maxAgeMinutes)) {
        throw new Error(`the values of the zappi are old (${zappi.dat} ${zappi.tim} UTC)`);
    }

    const fields = { chargingPower: zappi.div || 0 }; // div is missing when it is 0
    if (typeof zappi.che === 'number') {
        fields.chargeSessionkWh = zappi.che;
    }
    if (typeof zappi.zmo === 'number') {
        fields.chargerMode = zappi.zmo;
    }
    if (zappi.pst in plugStates) {
        fields.chargerPlugState = plugStates[zappi.pst];
    }
    await write(liveBucket, [`${measurement} ${Object.entries(fields).map(([key, value]) => `${key}=${value}`).join(',')}`], 's');
}

// ---------- 15-min values ----------

// Reads the session counter (chargeSessionkWh) and returns [time, kWh], without the resets at a new session
async function readCounter(from) {
    const query = `from(bucket: "${liveBucket}") |> range(start: ${new Date(from - 60 * minute).toISOString()}) ` +
        `|> filter(fn: (r) => r._measurement == "${measurement}" and r._field == "chargeSessionkWh") |> keep(columns: ["_time", "_value"])`;
    let data;
    try {
        ({ data } = await axios.post(`${influx.url}/api/v2/query?org=${influx.org}`, query, {
            timeout: 20000,
            headers: { 'Content-Type': 'application/vnd.flux', 'Accept': 'application/csv', 'Authorization': `Token ${token}` },
        }));
    } catch (err) {
        throw new Error(`InfluxDB: ${err.message}`);
    }
    const readings = String(data).split('\n').map(line => line.trim().split(','))
        .filter(columns => columns.length === 5 && columns[3] !== '_time')
        .map(columns => [Date.parse(columns[3]), Number(columns[4])])
        .sort((a, b) => a[0] - b[0]);
    let sum = 0;
    return readings.map(([time, value], i) => {
        const last = i ? readings[i - 1][1] : value;
        sum += value < last ? value : value - last;
        return [time, sum];
    });
}

// Rows of the API as { time: joules }. A row belongs to the minute BEFORE its time (checked with the powermeter).
function rowsToMinutes(rows) {
    const minutes = {};
    for (const row of rows) {
        const time = Date.UTC(row.yr, row.mon - 1, row.dom, row.hr || 0, row.min || 0); // hr and min are missing when 0
        minutes[time] = energyFields.reduce((sum, key) => sum + (row[key] || 0), 0); // missing when 0
    }
    return minutes;
}

// Returns the gaps as [first, last] missing minute
function findGaps(minutes, from) {
    const lastRow = Math.max(...Object.keys(minutes).map(Number));
    const gaps = [];
    let first = 0;
    for (let time = from + minute; time <= lastRow; time += minute) {
        if (!(time in minutes)) {
            first = first || time;
        } else if (first) {
            if ((time - first) / minute >= minGap) {
                gaps.push([first, time - minute]);
            }
            first = 0;
        }
    }
    return gaps;
}

// Fills the gaps: energy = difference of the session counter - minutes that are known. Returns { time: joules }.
// A gap stays open if there is no counter value before or after it.
function fillGaps(minutes, gaps, counter) {
    const filled = {};
    for (const [first, last] of gaps) {
        const before = counter.filter(([time]) => time < first).pop();
        const after = counter.find(([time]) => time >= last);
        if (!before || !after) {
            continue;
        }
        let joules = (after[1] - before[1]) * 3.6e6;
        for (let time = Math.floor(before[0] / minute + 1) * minute; time <= after[0]; time += minute) {
            joules -= minutes[time] || 0;
        }
        joules = Math.max(joules, 0);
        // Distribution within the gap like the counter, or evenly if it has no values there
        const at = time => {
            const next = counter.findIndex(reading => reading[0] >= time);
            if (next < 1) {
                return counter[next < 0 ? counter.length - 1 : 0][1];
            }
            const [[t0, v0], [t1, v1]] = [counter[next - 1], counter[next]];
            return v0 + (v1 - v0) * (time - t0) / (t1 - t0);
        };
        const total = at(last) - at(first - minute);
        const count = (last - first) / minute + 1;
        for (let time = first; time <= last; time += minute) {
            filled[time] = joules * (total > 0 ? (at(time) - at(time - minute)) / total : 1 / count);
        }
    }
    return filled;
}

// A window has the minutes (start, end]. Single minutes are often missing. The mean of the existing ones is much closer
// to the powermeter than counting them as 0. The first row of a day (0:00) belongs to the last window of the day before,
// which is incomplete here if that day wasn't read. So windows that end at or before "from" (start of the first day) are left out.
// Returns [end of the window, mean power in W, energy in kWh, part of the energy that comes from filled gaps in kWh]
function windowValues(minutes, filled, from) {
    const lastRow = Math.max(...Object.keys(minutes).map(Number));
    const windows = {};
    for (const [time, joules] of Object.entries({ ...filled, ...minutes })) {
        const end = Math.ceil(time / windowLength) * windowLength;
        const window = windows[end] = windows[end] || { count: 0, joules: 0, filled: 0 };
        window.count++;
        window.joules += joules;
        window.filled += time in minutes ? 0 : joules;
    }
    const kWh = watt => Number((watt * windowLength / 3.6e9).toFixed(6)); // W * ms -> kWh
    return Object.entries(windows)
        .filter(([end]) => Number(end) > from && Number(end) <= lastRow) // only complete windows
        .map(([end, window]) => {
            const watt = window.joules / (window.count * 60);
            return [Number(end), watt, kWh(watt), kWh(window.filled / (window.count * 60))];
        });
}

async function exportHistory() {
    if (!zappiSerial) {
        return; // no live values yet
    }
    // Same time and tag overwrite the old value, so outages are filled in without duplicates
    const now = Date.now();
    const days = firstHistoryRun ? 3 : new Date(now).getUTCHours() < 6 ? 1 : 0;
    const from = Math.floor(now / (24 * 60 * minute)) * 24 * 60 * minute - days * 24 * 60 * minute;
    let rows = [];
    for (let back = days; back >= 0; back--) {
        const date = new Date(now - back * 24 * 60 * minute);
        const data = await myenergi(`/cgi-jday-Z${zappiSerial}-${date.getUTCFullYear()}-${date.getUTCMonth() + 1}-${date.getUTCDate()}`);
        const dayRows = data && data[`U${zappiSerial}`];
        if (!Array.isArray(dayRows)) {
            throw new Error('no history in the answer');
        }
        rows = rows.concat(dayRows);
    }
    const minutes = rowsToMinutes(rows);
    const gaps = findGaps(minutes, from);
    const filled = gaps.length ? fillGaps(minutes, gaps, await readCounter(from)) : {};
    // The estimated part is always written, so that it becomes 0 if the cloud delivers the missing rows later
    const lines = windowValues(minutes, filled, from).map(([time, watt, kWh, estimated]) =>
        `${measurement},device=zappi chargingPower=${watt},chargedkWh15min=${kWh},chargedkWhEstimated=${estimated} ${time / 1000}`);
    if (lines.length) {
        await write(historyBucket, lines, 's');
    }
    firstHistoryRun = false;
}

// ---------- start ----------

// Logs an error once when it starts to fail and once when it works again
async function run(name, fn) {
    if (running[name]) {
        return;
    }
    running[name] = true;
    try {
        await fn();
        if (failed[name]) {
            console.log(`${name}: works again`);
        }
        failed[name] = false;
    } catch (err) {
        if (!failed[name]) {
            console.error(`${name}: ${err.message}`); // never log err itself, it contains the login data
        }
        failed[name] = true;
    }
    running[name] = false;
}

async function start() {
    if (!user || !password) {
        console.error('MYENERGI_HUB_SERIAL or MYENERGI_API_KEY is missing, see env_files/myenergi.env');
        return;
    }
    const { native } = await getObjectAsync(`system.adapter.${influxDbInstance}`);
    influx = { url: `${native.protocol}://${native.host}:${native.port}`, org: native.organization };

    console.log(`Starting zappi export to ${influx.url} into buckets "${liveBucket}" and "${historyBucket}" by org ${influx.org}`);

    await run('zappi live', exportLive);
    await run('zappi history', exportHistory);
    schedule('* * * * *', () => run('zappi live', exportLive));
    schedule('*/5 * * * *', () => run('zappi history', exportHistory));
}
start();
