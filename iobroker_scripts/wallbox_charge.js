// Charges the car up to a target SoC. Started by the Grafana dashboard "Auto laden" with one HTTP request (POST /charge).
// Copy of the ioBroker script "wallbox_charge". Only difference: the InfluxDB token is replaced by a placeholder.
// Serial number of the hub and API key come from env_files/myenergi.env, the token for the request from
// env_files/wallbox.env. Never log them, and never log complete error objects.
const axios = require('axios').default;
const crypto = require('crypto');
const http = require('http');
const env = require('process').env;

// true: check and log everything, but never change the charge limit of the car or the zappi
const testMode = true;

const influxDbInstance = 'influxdb.0';
const influxToken = '<influxdb token>';
const bucket = 'smarthome';
const measurement = 'car';
const bluelink = 'bluelink.0';
const stateRoot = '0_userdata.0.wallbox_charge';
const port = 8095;

const minute = 60 * 1000;
const hour = 60 * minute;

const targets = [50, 60, 70, 80, 90, 100]; // the car doesn't accept other limits
const modes = { fast: { id: 1, name: 'Fast' }, eco: { id: 2, name: 'Eco' }, 'eco+': { id: 3, name: 'Eco+' } };
const stopped = 4;
const usableKWh = 74;
const efficiency = { fast: 0.9, eco: 0.9, 'eco+': 0.9 }; // assumption, correct it after some charges
const fullKW = 10.8; // Fast and boosts
const ecoKW = 3.5; // Eco and Eco+ at most
const tolerance = 3; // %, only continue if more than this is missing at the end

const checkInterval = 30 * minute; // never check more often, and never wake up the car more often
const requestInterval = 5 * minute;
const maxAhead = 7 * 24 * hour;
const boostAhead = 23 * hour; // the smart boost only knows a time, no date
const answerTimeout = 3 * minute; // for the car
const maxAgeZappi = 5 * minute;
const min12V = 65; // %, below this the car isn't woken up
const maxErrors = 6;

// The adapter delivers one of two formats, depending on the car. The time must be the one reported by the car.
const carFormats = [
    {
        time: 'vehicleStatusRaw.vehicleStatus.time', utc: false,
        soc: 'vehicleStatus.battery.soc', soc12V: 'vehicleStatus.battery.soc-12V',
        limit: 'control.charge_limit_slow', limitDC: 'control.charge_limit_fast',
    },
    {
        time: 'vehicleStatusRaw.Date', utc: true,
        soc: 'vehicleStatusRaw.Green.BatteryManagement.BatteryRemain.Ratio', soc12V: 'vehicleStatusRaw.Electronics.Battery.Level',
        limit: 'vehicleStatusRaw.Green.ChargingInformation.TargetSoC.Standard',
        limitDC: 'vehicleStatusRaw.Green.ChargingInformation.TargetSoC.Quick',
    },
];

const director = 'director.myenergi.net';
const user = env.MYENERGI_HUB_SERIAL;
const password = env.MYENERGI_API_KEY;
let server = director;

let influx;
let plan = null; // the current plan, saved in ioBroker
let lastWake = 0;
let lastRequest = 0;
let lastExport = '';
let exportFailed = false;
let timer = null;
let queue = Promise.resolve(); // requests and checks run one after the other

// A reason to end the plan. Other errors (e.g. cloud not reachable) are tried again at the next check.
class Refusal extends Error {}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const two = number => String(number).padStart(2, '0');
const clock = time => `${two(new Date(time).getHours())}:${two(new Date(time).getMinutes())}`;
const date = time => `${two(new Date(time).getDate())}.${two(new Date(time).getMonth() + 1)}. ${clock(time)}`;
const percent = soc => `${Math.round(soc)} %`;
const kWhFor = (soc, target, mode) => Math.max(target - soc, 0) / 100 * usableKWh / efficiency[mode];
const socFor = (kWh, mode) => kWh * efficiency[mode] / usableKWh * 100;

// ---------- myenergi (login as in influxdb_export_zappi) ----------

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
        throw new Error(`myenergi: ${err.message}`);
    }
}

async function readZappi() {
    const data = await myenergi('/cgi-jstatus-Z');
    const zappi = data && data.zappi && data.zappi[0];
    if (!zappi) {
        throw new Error('myenergi: keine Wallbox in der Antwort');
    }
    // dat = DD-MM-YYYY, tim = HH:MM:SS, both UTC
    const [day, month, year] = zappi.dat.split('-');
    if (!(Date.now() - Date.parse(`${year}-${month}-${day}T${zappi.tim}Z`) < maxAgeZappi)) {
        throw new Error('Wallbox ist offline');
    }
    const lock = zappi.lck || 0; // bits: 0 locked now, 3 charge when locked, 4 this charge is allowed
    return {
        time: Date.now(),
        serial: zappi.sno,
        mode: zappi.zmo,
        plugged: zappi.pst !== 'A',
        fault: zappi.pst === 'F',
        locked: (lock & 1) === 1 && (lock & 24) === 0,
        power: zappi.div || 0, // W, missing when 0
        session: zappi.che || 0, // kWh of this session
        carDone: zappi.sta === 5, // the car doesn't take more
        boostKWh: zappi.sbk,
    };
}

// The only function that sends commands to the zappi
async function command(zappi, values) {
    if (testMode) {
        console.log(`TEST, not sent: zappi command ${values}`);
        return;
    }
    console.log(`zappi command ${values}`);
    const answer = await myenergi(`/cgi-zappi-mode-Z${zappi.serial}-${values}`);
    if (!answer || Number(answer.status) !== 0) {
        throw new Error('Wallbox hat den Befehl abgelehnt');
    }
}

// Waits until the zappi reports the new state. Returns false if it doesn't.
async function confirmed(check) {
    if (testMode) {
        return true;
    }
    for (let i = 0; i < 9; i++) {
        await pause(10 * 1000);
        try {
            if (check(await readZappi())) {
                return true;
            }
        } catch (err) {
            // try again, the cloud often fails for a moment
        }
    }
    return false;
}

async function setMode(zappi, mode) {
    await command(zappi, `${mode}-0-0-0000`);
    if (!(await confirmed(state => state.mode === mode))) {
        throw new Error('Wallbox hat den Modus nicht bestätigt');
    }
}

async function cancelBoost(zappi) {
    if (plan.boost) {
        await command(zappi, '0-2-0-0000');
        plan.boost = null;
    }
}

// Smart boost: the zappi itself starts full power at the latest possible time. The kWh count for the whole session, the
// time is local time (both not tested yet, see plans/grafana-infinity-actions.md).
// Returns a warning if it isn't confirmed. Then the next checks notice if it doesn't start.
async function sendSmartBoost(zappi, missing) {
    await cancelBoost(zappi);
    const total = Math.min(Math.ceil(zappi.session + missing), 99);
    plan.boost = { type: 'smart', total: -100 }; // if the answer gets lost: cancelled and sent again at the next check
    await command(zappi, `0-11-${total}-${clock(plan.end).replace(':', '')}`);
    plan.boost.total = total;
    return (await confirmed(state => state.boostKWh === total)) ? '' : ' (Smart Boost nicht bestätigt)';
}

// Full power immediately. Needs the mode Eco or Eco+.
async function sendFullPower(zappi, missing) {
    if (plan.forcedFast) {
        return setMode(zappi, modes.fast.id);
    }
    await cancelBoost(zappi);
    plan.boost = { type: 'full' };
    await command(zappi, `0-10-${Math.min(Math.ceil(missing), 99)}-0000`);
}

// ---------- InfluxDB ----------

async function influxRequest(path, body, contentType) {
    try {
        const { data } = await axios.post(`${influx.url}/api/v2/${path}org=${influx.org}`, body, {
            timeout: 20000,
            headers: { 'Content-Type': contentType, 'Accept': 'application/csv', 'Authorization': `Token ${influxToken}` },
        });
        return data;
    } catch (err) {
        throw new Error(`InfluxDB: ${err.message}`);
    }
}

async function write(fields, time) {
    const text = value => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const values = Object.entries(fields).filter(([, value]) => value !== null && value !== undefined)
        .map(([key, value]) => `${key}=${typeof value === 'string' ? text(value) : value}`);
    await influxRequest(`write?bucket=${bucket}&precision=ms&`, `${measurement} ${values.join(',')} ${time}`, 'text/plain');
}

// What influxdb_export_zappi recorded since "from": charged kWh, and if the car was unplugged
async function zappiSince(from, zappi) {
    const start = Math.max(from, Date.now() - 14 * 24 * hour);
    const query = `from(bucket: "${bucket}") |> range(start: ${new Date(start - 10 * minute).toISOString()}) ` +
        '|> filter(fn: (r) => r._measurement == "power" and (r._field == "chargeSessionkWh" or r._field == "chargerPlugState")) ' +
        '|> keep(columns: ["_time", "_field", "_value"])';
    const rows = String(await influxRequest('query?', query, 'application/vnd.flux')).split('\n').map(line => line.trim().split(','));
    let header = [];
    const readings = [];
    let unplugged = !zappi.plugged || start > from;
    for (const row of rows) {
        if (row.includes('_time')) {
            header = row;
            continue;
        }
        if (row.length < header.length || row.length < 3) {
            continue;
        }
        const value = name => row[header.indexOf(name)];
        const time = Date.parse(value('_time'));
        if (value('_field') === 'chargeSessionkWh') {
            readings.push([time, Number(value('_value'))]);
        } else if (time > from && Number(value('_value')) === 0) {
            unplugged = true;
        }
    }
    readings.push([zappi.time, zappi.session]);
    readings.sort((a, b) => a[0] - b[0]);
    let charged = 0;
    for (let i = 1; i < readings.length; i++) {
        const [time, value] = readings[i];
        const last = readings[i - 1][1];
        if (time > start && value >= last) {
            charged += value - last;
        } else if (time > start && last - value > 0.5) { // the counter starts at 0 in a new session
            charged += value; // a smaller step back only means that two readings are in the wrong order
        }
    }
    return { charged, unplugged };
}

// ---------- car ----------

async function read(id) {
    const state = (await existsStateAsync(id)) ? await getStateAsync(id) : null;
    return state && state.val !== null && state.val !== undefined ? state : null;
}

// YYYYMMDDhhmmss. Local time or UTC, depending on the format.
function parseCarTime(text, utc) {
    const match = String(text).match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/);
    if (!match) {
        return null;
    }
    const [year, month, day, h, m, s] = match.slice(1).map(Number);
    const time = utc ? Date.UTC(year, month - 1, day, h, m, s) : new Date(year, month - 1, day, h, m, s).getTime();
    return time < Date.now() + 5 * minute ? time : null; // a time in the future means that the time zone is wrong
}

// Last values reported by the car, from the states of the adapter. null if there are none.
async function readCar() {
    const ids = $(`state[id=${bluelink}.*.control.charge_limit_slow]`);
    if (!ids.length) {
        return null;
    }
    const root = ids[0].slice(0, -'.control.charge_limit_slow'.length);
    let format = null;
    let time = null;
    for (const candidate of carFormats) {
        const state = await read(`${root}.${candidate.time}`);
        if (state && (!time || state.ts > time.ts)) {
            format = candidate;
            time = state;
        }
    }
    if (!format) {
        return null;
    }
    // Without ack it is our own command, with a quality it is only the default value of the adapter
    const reported = state => state && state.ack && !state.q && Number.isFinite(Number(state.val)) ? Number(state.val) : null;
    const limit = await read(`${root}.${format.limit}`);
    return {
        root,
        time: parseCarTime(time.val, format.utc),
        soc: reported(await read(`${root}.${format.soc}`)),
        soc12V: reported(await read(`${root}.${format.soc12V}`)),
        limit: reported(limit),
        limitTime: limit ? limit.ts : 0,
        limitDC: reported(await read(`${root}.${format.limitDC}`)),
    };
}

async function connected() {
    const alive = await read(`system.adapter.${bluelink}.alive`);
    const connection = await read(`${bluelink}.info.connection`);
    return Boolean(alive && alive.val && connection && connection.val);
}

// Wakes up the car and waits for new values. Returns the reason if this isn't possible.
async function wakeCar(car) {
    const wait = lastWake + checkInterval - Date.now();
    if (wait > 2 * minute) {
        return 'Auto wurde gerade erst abgefragt';
    }
    if (!(await connected())) {
        return 'Bluelink nicht verbunden';
    }
    if (!(car.soc12V >= min12V)) {
        return `12-V-Batterie ${car.soc12V === null ? 'unbekannt' : percent(car.soc12V)}`;
    }
    if (wait > 0) {
        await pause(wait);
    }
    lastWake = Date.now();
    await setStateAsync(`${stateRoot}.lastWake`, lastWake, true);
    console.log('Waking up the car to read the SoC');
    await setStateAsync(`${car.root}.control.force_refresh_from_car`, true);
    for (let waited = 0; waited < answerTimeout; waited += 5000) {
        await pause(5000);
        const now = await readCar();
        if (now && now.time > car.time) {
            await pause(5000); // the adapter writes its states one after the other
            return '';
        }
    }
    return 'Auto antwortet nicht';
}

// SoC = last value reported by the car + energy charged since then. The car is only woken up if "mayWake" is set and this
// isn't exact: something was charged since then, or the car was unplugged. Returns null if there is no SoC at all.
async function readSoc(zappi, mayWake) {
    let car = await readCar();
    if (!car || car.soc === null) {
        return null;
    }
    const since = async () => car.time ? zappiSince(car.time, zappi) : { charged: 0, unplugged: true };
    let { charged, unplugged } = await since();
    let warning = '';
    if (mayWake && (unplugged || charged > 0.2)) {
        warning = await wakeCar(car);
        car = (await readCar()) || car;
        ({ charged, unplugged } = await since());
    }
    if (unplugged && !warning) {
        warning = 'nicht aktuell';
    }
    const soc = Math.min(car.soc + socFor(charged, plan.mode), 100);
    return { soc, warning: warning && ` (Ladestand ${car.time ? `von ${date(car.time)}` : 'ohne Zeit'}: ${warning})` };
}

// The only function that changes the car. Ends the plan if the car doesn't confirm the limit.
async function setLimit(target) {
    const car = await readCar();
    if (car && car.limit === target) {
        return;
    }
    if (!car || car.limitDC === null) {
        throw new Refusal('Ladegrenzen des Autos unbekannt'); // the adapter would also set the DC limit, to 100 %
    }
    if (testMode) {
        console.log(`TEST, not sent: charge limit ${target} %, now ${car.limit} %, DC ${car.limitDC} %`);
        return;
    }
    if (!(await connected())) {
        throw new Refusal('Bluelink nicht verbunden, Ladegrenze nicht gesetzt');
    }
    console.log(`Charge limit ${target} %, was ${car.limit} %, DC stays at ${car.limitDC} %`);
    // The adapter always sends both limits and takes the DC limit from this state. With ack it isn't a command.
    await setStateAsync(`${car.root}.control.charge_limit_fast`, car.limitDC, true);
    const sent = Date.now();
    await setStateAsync(`${car.root}.control.charge_limit_slow`, target, false);
    for (let waited = 5000; waited <= answerTimeout; waited += 5000) {
        await pause(5000);
        if (waited % minute === 30 * 1000) {
            await setStateAsync(`${car.root}.control.force_refresh_from_server`, true); // doesn't wake up the car
        }
        const now = await readCar();
        if (now && now.limit === target && now.limitTime > sent) {
            return;
        }
    }
    throw new Refusal('Auto hat die Ladegrenze nicht bestätigt');
}

// Only if there are new values. Logs an error only once.
async function exportCar() {
    try {
        const car = await readCar();
        if (!car || !car.time || car.soc === null) {
            return;
        }
        const fields = { soc: car.soc, soc12V: car.soc12V, chargeLimit: car.limit };
        const values = JSON.stringify([car.time, fields]);
        if (values !== lastExport) {
            await write(fields, car.time);
            lastExport = values;
        }
        exportFailed = false;
    } catch (err) {
        if (!exportFailed) {
            console.error(`Export of the car values: ${err.message}`);
        }
        exportFailed = true;
    }
}

// ---------- plan ----------

async function savePlan() {
    await setStateAsync(`${stateRoot}.plan`, plan ? JSON.stringify(plan) : '', true);
}

// Sets the zappi to Stopped if this or the replaced plan changed it, and deletes the plan
async function endPlan(text, zappi) {
    if (plan.started) {
        zappi = zappi || await readZappi();
        await cancelBoost(zappi);
        await setMode(zappi, stopped);
    }
    plan = null;
    return text;
}

const calculatedEnd = () => plan.departure - (plan.target > 80 ? 60 : 30) * minute;

// "started" is the start of the last check. With a departure the times count back from the calculated end, so that the last
// one is exactly at the calculated end. One minute less than 30 is accepted, because timers are never exact.
function nextCheck(started) {
    const earliest = started + checkInterval;
    if (!plan.departure) {
        return Math.max(plan.end || 0, earliest);
    }
    if (started >= plan.departure) {
        return earliest; // the zappi couldn't be stopped
    }
    const end = calculatedEnd();
    if (end < earliest - minute) {
        // The last one is at the departure, even if this is less than 30 minutes away. It doesn't ask the car.
        return plan.departure - checkInterval < earliest - minute ? plan.departure : plan.departure - checkInterval;
    }
    // While waiting for the smart boost there is nothing to check
    const from = plan.phase === 'charge' && !plan.boost ? Math.max(earliest, plan.departure - boostAhead) : earliest;
    return end - Math.floor((end - from + minute) / checkInterval) * checkInterval;
}

// Check at the start, and again after the car was unplugged. If it fails, everything is done again at the next check.
async function startCheck(zappi) {
    plan.phase = 'start';
    await cancelBoost(zappi);
    if (zappi.fault) {
        throw new Refusal('Störung an der Wallbox');
    }
    // Without a car the zappi is always locked, so check the plug first
    const problem = !zappi.plugged ? 'Auto ist nicht angesteckt' : zappi.locked ? 'Wallbox ist gesperrt' : '';
    if (problem && !plan.departure) {
        throw new Refusal(problem);
    }
    if (problem) {
        return `wartet, ${problem}: ${modes[plan.mode].name}, ${plan.target} % bis ${date(plan.departure)}`;
    }
    const reading = await readSoc(zappi, true);
    if (!reading) {
        throw new Refusal('Ladestand unbekannt, keine Daten von Bluelink');
    }
    const { soc, warning } = reading;
    if (soc >= plan.target) {
        return endPlan(`nicht nötig: ${percent(soc)}, Ziel ${plan.target} %${warning}`, zappi);
    }
    await setLimit(plan.target);

    zappi = await readZappi(); // the car may have needed some minutes
    plan.started = plan.started || !testMode;
    plan.forcedFast = false;
    plan.start = Date.now();
    plan.kWh = kWhFor(soc, plan.target, plan.mode);
    await savePlan();
    await setMode(zappi, modes[plan.mode].id);

    const hoursFull = plan.kWh / fullKW;
    let text = `${modes[plan.mode].name}, ${Math.round(soc)} -> ${plan.target} %`;
    const energy = `, ${Math.round(plan.kWh)} kWh`;
    if (plan.mode === 'fast') {
        plan.end = plan.start + hoursFull * hour;
        text = `lädt: ${text}${energy}, fertig ca. ${date(plan.end)}`;
    } else if (!plan.departure) {
        plan.end = plan.start + plan.kWh / ecoKW * hour;
        text = `lädt: ${text}${energy}, frühestens fertig ${date(plan.end)}`;
    } else {
        plan.end = calculatedEnd();
        text = `geplant: ${text} bis ${date(plan.departure)}${energy}`;
        if (plan.start + hoursFull * hour > plan.end) {
            await sendFullPower(zappi, plan.kWh);
            const reachable = Math.min(soc + socFor((plan.departure - Date.now()) / hour * fullKW, 'fast'), plan.target);
            text += `, volle Leistung ab sofort, zur Abfahrt ca. ${percent(reachable)}`;
        } else if (plan.departure - Date.now() <= boostAhead) {
            text += await sendSmartBoost(zappi, plan.kWh);
        }
    }
    plan.phase = 'charge';
    return text + warning;
}

// Without a SoC from the car: from the energy that was calculated at the start
async function estimateSoc(zappi, reading) {
    if (reading) {
        return reading.soc;
    }
    const { charged } = await zappiSince(plan.start, zappi);
    return plan.target - socFor(Math.max(plan.kWh - charged, 0), plan.mode);
}

// Every 30 minutes until the calculated end, only with a departure. Doesn't wake up the car.
async function betweenCheck(zappi) {
    let soc = await estimateSoc(zappi, await readSoc(zappi, false));
    if (soc >= plan.target) {
        // Check before stopping, here the car may be woken up
        const reading = await readSoc(zappi, true);
        soc = await estimateSoc(zappi, reading);
        if (soc >= plan.target - tolerance) {
            return endPlan(`fertig: ${percent(soc)}${reading ? reading.warning : ''}`, zappi);
        }
    }
    const missing = kWhFor(soc, plan.target, plan.mode);
    const text = `lädt: ${modes[plan.mode].name}, ${percent(soc)}, Ziel ${plan.target} % bis ${date(plan.departure)}`;
    const lowPower = state => state.power < (soc < 80 ? 9000 : 500); // above 80 % the car may reduce the power by itself
    if (Date.now() >= plan.end - missing / fullKW * hour && lowPower(zappi)) {
        await pause(3 * minute); // full power may have started just now
        zappi = await readZappi();
        if (lowPower(zappi)) {
            await cancelBoost(zappi);
            await setMode(zappi, modes.fast.id);
            plan.forcedFast = true;
            return `${text}, Smart Boost lädt nicht, deshalb Fast`;
        }
        return text;
    }
    if (plan.forcedFast || (plan.boost && plan.boost.type === 'full')) {
        return text;
    }
    if (!plan.boost || Math.abs(missing - (plan.boost.total - zappi.session)) > 3) {
        return text + await sendSmartBoost(zappi, missing);
    }
    return text;
}

// Check at the calculated end: stop, or charge the rest if more than 3 % are missing
async function endCheck(zappi) {
    const name = modes[plan.mode].name;
    const { charged } = await zappiSince(plan.start, zappi);
    const rest = Math.max(plan.kWh - charged, 0);
    if (!plan.departure && plan.mode !== 'fast' && rest > 0.5 && !zappi.carDone) {
        plan.end = Date.now() + rest / ecoKW * hour; // not enough sun until now, the car isn't asked
        return `lädt: ${name}, ${Math.round(charged)} von ${Math.round(plan.kWh)} kWh, frühestens fertig ${date(plan.end)}`;
    }
    const reading = await readSoc(zappi, true);
    if (!reading && (rest <= 0.5 || zappi.carDone)) {
        return endPlan(`fertig: ${Math.round(charged)} kWh geladen, Ladestand nicht lesbar`, zappi);
    }
    const soc = await estimateSoc(zappi, reading);
    const warning = reading ? reading.warning : ' (Ladestand nicht lesbar)';
    if (soc >= plan.target - tolerance) {
        return endPlan(`fertig: ${percent(soc)}${warning}`, zappi);
    }
    // Without this the car would be woken up every 30 minutes for days
    plan.idle = charged < 0.5 ? (plan.idle || 0) + 1 : 0;
    if (plan.idle >= 2 && !plan.departure) {
        return endPlan(`abgebrochen: Auto lädt nicht, ${percent(soc)}${warning}`, zappi);
    }
    plan.start = Date.now();
    plan.kWh = kWhFor(soc, plan.target, plan.mode);
    const text = `lädt den Rest: ${name}, ${Math.round(soc)} -> ${plan.target} %, ${Math.round(plan.kWh)} kWh${warning}`;
    if (plan.departure) {
        await sendFullPower(zappi, plan.kWh);
        return text;
    }
    if (zappi.mode !== modes[plan.mode].id) {
        await setMode(zappi, modes[plan.mode].id);
    }
    plan.end = plan.start + plan.kWh / (plan.mode === 'fast' ? fullKW : ecoKW) * hour;
    return text;
}

// At the departure the plan always ends. Doesn't wake up the car.
async function departureCheck(zappi) {
    if (plan.phase === 'start') {
        const reason = !zappi.plugged ? 'Auto ist nicht angesteckt' : zappi.locked ? 'Wallbox ist gesperrt' : 'siehe Log';
        return endPlan(`beendet, nicht geladen: ${reason}`, zappi);
    }
    const reading = await readSoc(zappi, false);
    if (!reading) {
        return endPlan('beendet zur Abfahrt, Ladestand nicht lesbar', zappi);
    }
    const reached = reading.soc >= plan.target - tolerance;
    return endPlan(`${reached ? 'fertig:' : 'nur'} ${percent(reading.soc)}${reached ? '' : `, Ziel ${plan.target} %`}${reading.warning}`, zappi);
}

async function runCheck(now, lastCheck) {
    const zappi = await readZappi();
    if (plan.departure && now >= plan.departure) {
        return departureCheck(zappi);
    }
    if (plan.phase === 'start') {
        return startCheck(zappi);
    }
    // Somebody stopped the charge in the myenergi app. Don't start it again.
    if (zappi.mode === stopped && !testMode) {
        await cancelBoost(zappi);
        plan = null;
        return 'beendet: in der myenergi-App gestoppt';
    }
    if (!zappi.plugged) {
        if (!plan.departure || now >= plan.end) {
            const reading = await readSoc(zappi, false);
            return endPlan(`beendet: Auto abgesteckt${reading ? ` bei ${percent(reading.soc)}` : ''}`, zappi);
        }
        return startCheck(zappi);
    }
    if (zappi.fault) {
        throw new Error('Störung an der Wallbox');
    }
    if ((await zappiSince(lastCheck, zappi)).unplugged) { // and plugged in again, this is a new session
        return startCheck(zappi);
    }
    return now >= plan.end - minute ? endCheck(zappi) : betweenCheck(zappi);
}

async function check() {
    if (!plan) {
        return;
    }
    const current = plan; // endPlan deletes it
    const started = Date.now();
    const lastCheck = current.lastCheck || started;
    current.lastCheck = started;
    let text;
    try {
        text = await runCheck(started, lastCheck);
        current.errors = 0;
    } catch (err) {
        current.errors = (current.errors || 0) + 1;
        const retry = !(err instanceof Refusal) && (current.departure || current.started);
        const giveUp = current.errors >= maxErrors && started > (current.departure || 0) + maxErrors * checkInterval;
        text = `Fehler: ${err.message}`;
        if (!retry || giveUp) {
            text = `${current.start ? 'abgebrochen' : 'nicht gestartet'}: ${err.message}`;
            try {
                await endPlan('');
            } catch (stopError) {
                text += `. Nicht gestoppt (${stopError.message}), bitte in der myenergi-App prüfen`;
                plan = giveUp ? null : plan;
            }
        }
    }
    if (plan) {
        plan.next = Math.round(nextCheck(started));
        timer = setTimeout(() => enqueue(check), Math.max(plan.next - Date.now(), 0));
    }
    await savePlan();
    await report(current, text);
}

async function report(current, text) {
    const result = (testMode ? 'TEST: ' : '') + text;
    console.log(`${result}${plan ? `. Next check: ${date(plan.next)}` : ''}`);
    await write({
        chargeTarget: current.target,
        chargeModeRequested: modes[current.mode].id,
        chargeDeparture: current.departure || 0,
        chargePlannedkWh: Number((current.kWh || 0).toFixed(1)),
        chargeNextCheck: plan ? plan.next : 0,
        chargeResult: result,
    }, Date.now());
}

// A new request replaces the old plan and cancels its boost
async function newPlan({ target, mode, departure }) {
    clearTimeout(timer);
    const old = plan;
    plan = { target, mode, departure, phase: 'start', started: Boolean(old && old.started), boost: old ? old.boost : null };
    await savePlan();
    await check();
}

function enqueue(job) {
    queue = queue.then(job).catch(err => console.error(err.message)); // never log err itself, it contains the login data
}

// ---------- HTTP server ----------

const hash = text => crypto.createHash('sha256').update(String(text)).digest();

// Returns the checked values or throws an error with a message for the user
function parseRequest(body) {
    let data;
    try {
        data = JSON.parse(body);
    } catch (err) {
        throw new Error('Ungültige Anfrage');
    }
    const { target, mode, departure } = data || {};
    if (!targets.includes(target)) {
        throw new Error(`Ziel-SoC muss einer dieser Werte sein: ${targets.join(', ')}`);
    }
    if (typeof mode !== 'string' || !Object.prototype.hasOwnProperty.call(modes, mode)) {
        throw new Error(`Modus muss einer dieser Werte sein: ${Object.keys(modes).join(', ')}`);
    }
    if (mode === 'fast' || departure === undefined || departure === null || departure === '') {
        return { target, mode, departure: null };
    }
    const time = /T.*(Z|[+-]\d\d:\d\d)$/.test(departure) ? Date.parse(departure) : NaN; // without a time zone it is ambiguous
    if (!Number.isFinite(time)) {
        throw new Error('Abfahrt ist ungültig');
    }
    if (time <= Date.now()) {
        throw new Error('Abfahrt liegt in der Vergangenheit');
    }
    if (time > Date.now() + maxAhead) {
        throw new Error('Abfahrt darf höchstens 7 Tage in der Zukunft liegen');
    }
    return { target, mode, departure: time };
}

// A rejected request gets the status 200 and accepted = false. With an error status Grafana wouldn't show the reason.
const httpServer = http.createServer((req, res) => {
    const answer = (status, text) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Connection': 'close' });
        res.end(JSON.stringify({ accepted: status === 202, message: text }));
    };
    if (!crypto.timingSafeEqual(hash(req.headers.authorization || ''), hash(`Bearer ${env.WALLBOX_TOKEN}`))) {
        return answer(401, 'Falscher Token');
    }
    if (req.url !== '/charge' || req.method !== 'POST') {
        return answer(404, 'Unbekannte Adresse');
    }
    let body = '';
    req.on('data', chunk => {
        body += chunk;
        if (body.length > 1000) {
            req.destroy();
        }
    });
    req.on('end', () => {
        try {
            const values = parseRequest(body);
            if (Date.now() - lastRequest < requestInterval) {
                return answer(200, 'Nur eine Anfrage alle 5 Minuten möglich');
            }
            lastRequest = Date.now();
            console.log(`Request: target ${values.target} %, mode ${values.mode}, departure ${values.departure ? date(values.departure) : 'none'}`);
            enqueue(() => newPlan(values));
            answer(202, testMode ? 'Angenommen (Testmodus, es wird nicht geladen)' : 'Angenommen');
        } catch (err) {
            answer(200, err.message);
        }
    });
    req.on('error', () => {});
});

// ---------- start ----------

async function start() {
    if (!user || !password || !env.WALLBOX_TOKEN) {
        console.error('A login is missing, see env_files/myenergi.env and env_files/wallbox.env');
        return;
    }
    const { native } = await getObjectAsync(`system.adapter.${influxDbInstance}`);
    influx = { url: `${native.protocol}://${native.host}:${native.port}`, org: native.organization };

    await createStateAsync(`${stateRoot}.plan`, '', { name: 'Current plan', type: 'string', role: 'json', write: false });
    await createStateAsync(`${stateRoot}.lastWake`, 0, { name: 'Last time the car was woken up', type: 'number', role: 'value.time', write: false });
    const wake = await read(`${stateRoot}.lastWake`);
    lastWake = wake ? Number(wake.val) : 0;
    const saved = await read(`${stateRoot}.plan`);
    if (saved && saved.val) {
        plan = JSON.parse(saved.val);
        console.log(`Continuing the saved plan: target ${plan.target} %, mode ${plan.mode}`);
        timer = setTimeout(() => enqueue(check), Math.max((plan.next || 0) - Date.now(), 0));
    }

    httpServer.on('error', err => console.error(`HTTP server: ${err.message}`));
    httpServer.listen(port, () => console.log(`Waiting for requests on port ${port}${testMode ? ', TEST MODE: nothing is changed' : ''}`));
    schedule('*/5 * * * *', exportCar);
}

// Otherwise the port stays in use after a restart of the script
onStop(callback => {
    httpServer.close();
    httpServer.closeAllConnections();
    callback();
}, 2000);

start().catch(err => console.error(err.message));
