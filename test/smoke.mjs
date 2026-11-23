#!/usr/bin/env node
// MVL Sim smoke test: needs no Connect IQ SDK, no Garmin files and no browser, so it runs anywhere
// (also in CI on Linux, macOS and Windows).
//
//   node test/smoke.mjs
//
// 1. The sample generator writes the same bytes as samples/sample-ride.fit and samples/sample-course.fit.
// 2. The FIT decoder and ride builder read the sample ride; the sample course is followed along it.
// 3. The example data field is read, translated and run over the whole ride (stand-ins for the device,
//    its fonts and the canvas), and draws its power.
// 4. The server starts (through start.sh on macOS / Linux) with an empty Connect IQ folder, finds the
//    sample project and setup, serves the page, the README and the FIT file, and refuses a foreign Host.

import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir, platform } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import { decodeFit } from '../web/fit.js';
import { buildRide } from '../web/ride.js';
import { isCourseFit, buildCourse, applyCourse } from '../web/course.js';
import { readBundle } from '../bundle.mjs';
import { Ciq } from '../ciq.mjs';
import { Sim } from '../web/sim.js';
import { METRICS, UNITS } from '../web/builtin.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SAMPLES = join(ROOT, 'samples');
const IS_WIN = platform() === 'win32';
let failed = 0;
function check(name, ok, detail = '') {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`);
    if (!ok) failed++;
}
const tmp = mkdtempSync(join(tmpdir(), 'mvl-sim-smoke-'));

// ------------------------------------------------------------ 1. sample generator

const regenerated = join(tmp, 'sample-ride.fit'), regeneratedCourse = join(tmp, 'sample-course.fit');
execFileSync(process.execPath, [join(SAMPLES, 'make-sample-ride.mjs'), regenerated, regeneratedCourse]);
check('sample ride generator is deterministic', readFileSync(regenerated).equals(readFileSync(join(SAMPLES, 'sample-ride.fit'))));
check('sample course generator is deterministic', readFileSync(regeneratedCourse).equals(readFileSync(join(SAMPLES, 'sample-course.fit'))));

// ------------------------------------------------------------ 2. FIT decoder and ride

const buf = readFileSync(join(SAMPLES, 'sample-ride.fit'));
const ride = buildRide(decodeFit(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)));
check('sample ride has 2460 seconds', ride.secs.length === 2460, String(ride.secs.length));
check('sample ride has gears, radar and battery', ride.hasGears && ride.hasRadar && ride.hasBattery);
check('sample ride total ascent 115 m', ride.sessionAscent === 115, String(ride.sessionAscent));
check('sample ride FTP 250', ride.ftp === 250, String(ride.ftp));
const events = ride.secs.flatMap(s => s.events);
const cbuf = readFileSync(join(SAMPLES, 'sample-course.fit'));
const cfit = decodeFit(cbuf.buffer.slice(cbuf.byteOffset, cbuf.byteOffset + cbuf.length));
const course = buildCourse(cfit, 'sample-course.fit');
check('sample course read', isCourseFit(cfit) && course && course.name === 'Sample circle' && course.points.length === 8 && course.total === 20000,
    course ? `${course.name}, ${course.points.length} points, ${course.total} m` : 'null');
applyCourse(ride, course);
// Second 1300 is on the second lap past its Climb point: the next point is the second lap's Summit
const c1300 = ride.secs[1300].course;
check('course followed on the second lap', c1300 && c1300.nextName === 'Summit' && Math.abs(c1300.nextDist - (12500 - ride.secs[1300].distance)) < 30 && c1300.off < 5,
    JSON.stringify(c1300));
check('course ends at the destination', ride.secs[ride.secs.length - 1].course === null);
check('sample ride timer events', JSON.stringify(events) === JSON.stringify(['start', 'lap', 'pause', 'resume', 'pause']), events.join(','));

// ------------------------------------------------------------ 3. example field over the whole ride

const ciq = new Ciq({ ciq: join(tmp, 'no-connectiq') });
const bundle = readBundle(join(SAMPLES, 'example-field'), 'edge1050', 'monkey.jungle', 'eng', ciq);
check('example field: sources read', bundle.sources.length === 2, bundle.sources.map(s => s.file).join(', '));

const drawn = [];
const font = (height) => ({
    height, ascent: Math.round(height * 0.8),
    width: (t) => String(t).length * height * 0.5,
    draw: (ctx, x, y, text) => drawn.push(String(text)),
});
const fontSet = {
    get: (f) => font(typeof f === 'string' ? 30 : 20 + (Number(f) | 0) * 10),
    bitmap: () => font(40),
    vector: () => null,
};
fontSet.builtins = fontSet;
// A canvas context that accepts everything
const ctx = new Proxy({}, { get: (o, k) => (k in o ? o[k] : () => ({ data: new Uint8ClampedArray(4) })), set: (o, k, v) => { o[k] = v; return true; } });
const device = { id: 'edge1050', width: 480, height: 800, memoryLimit: 131072,
    layouts: [{ name: '1 Field', fields: [{ x: 0, y: 0, w: 480, h: 400, obscurity: [] }] }] };
const sim = new Sim({ bundle, device, fonts: fontSet, ride, ctx, images: new Map(),
    settings: { props: { ftp: 250 }, night: false, weatherMode: 'none', wind: null, userFtp: null, layout: 0, field: 0, others: [] } });
let crashed = null;
for (const k of [0, 30, 600, 1330, 2141, ride.secs.length - 1]) {
    sim.seek(k);
    drawn.length = 0;
    sim.render();
    if (sim.error) { crashed = `${k}: ${sim.error.message || sim.error}`; break; }
}
check('example field runs over the whole ride', !crashed, crashed || '');
sim.seek(2141);
drawn.length = 0;
sim.render();
sim.seek(1300);
check('Activity.Info navigation fields', sim.info.nameOfNextPoint === 'Summit' && sim.info.nameOfDestination === 'Sample circle' && sim.info.distanceToNextPoint instanceof Object,
    String(sim.info.nameOfNextPoint));
sim.seek(2141);
drawn.length = 0;
sim.render();
check('example field draws 3 s power and zone', drawn.includes('218') && drawn.some(t => /Z3/.test(t)), drawn.join(' | '));

// Units: the device's own fields and System.getDeviceSettings() follow the setup's units
const sec = ride.secs[2141];
const mph = METRICS.speed.value(sec, 2141, ride, UNITS.statute), kmh = METRICS.speed.value(sec, 2141, ride, UNITS.metric);
check('statute speed in mph', Math.abs(+mph - +kmh / 1.609344) < 0.06, `${kmh} km/h = ${mph} mph`);
const ft = METRICS.altitude.value(sec, 2141, ride, UNITS.statute);
check('statute elevation in feet', Math.abs(+ft - sec.altitude * 3.2808399) < 0.6, `${sec.altitude.toFixed(1)} m = ${ft} ft`);
const units = (u) => { sim.settings = { ...sim.settings, units: u }; return sim.rt.T.System.getDeviceSettings().distanceUnits; };
check('DeviceSettings distanceUnits follows the setup', units('statute') === 1 && units('metric') === 0);
// 12-hour clock: the Edge shows 3:53 (no AM/PM) and apps see is24Hour false
const afternoon = { ...sec, t: ride.tStart + 6 * 3600 + 53 * 60 }; // 15:53 local in the sample ride
const t24 = METRICS.timeOfDay.value(afternoon, 0, ride, UNITS.metric), t12 = METRICS.timeOfDay.value(afternoon, 0, ride, { ...UNITS.metric, clock12: true });
check('12-hour Time of Day', t24 === '15:53' && t12 === '3:53', `${t24} / ${t12}`);
sim.settings = { ...sim.settings, clock12: true };
check('DeviceSettings is24Hour follows the setup', sim.rt.T.System.getDeviceSettings().is24Hour === false);
sim.settings = { ...sim.settings, clock12: false };

// ANT+ light network: a small light-control field (Monkey C, inline) over the sample ride. The taillight is in
// the network while the radar is on; the field turns it off, to fast flash while a vehicle is behind.
const LIGHT_FIELD = `
import Toybox.Activity;
import Toybox.AntPlus;
import Toybox.Application;
import Toybox.Lang;
import Toybox.WatchUi;
class LightApp extends Application.AppBase {
    function initialize() { AppBase.initialize(); }
    function getInitialView() as [Views] or [Views, InputDelegates] { return [new LightView()]; }
}
class Listener extends AntPlus.LightNetworkListener {
    var states as Number = 0;
    var updates as Number = 0;
    function initialize() { LightNetworkListener.initialize(); }
    function onLightNetworkStateUpdate(data as AntPlus.LightNetworkState) as Void { states++; }
    function onBikeLightUpdate(data as AntPlus.BikeLight) as Void { updates++; }
}
class LightView extends WatchUi.DataField {
    var listener as Listener;
    var net as AntPlus.LightNetwork;
    var radar as AntPlus.BikeRadar;
    var batt as Number or Null = null;
    function initialize() {
        DataField.initialize();
        listener = new Listener();
        net = new AntPlus.LightNetwork(listener);
        radar = new AntPlus.BikeRadar(null);
    }
    function compute(info as Activity.Info) as Void {
        if (net.getNetworkState() != AntPlus.LIGHT_NETWORK_STATE_FORMED) { return; }
        var lights = net.getBikeLights() as Array<AntPlus.BikeLight>;
        if (lights[0].type != AntPlus.LIGHT_TYPE_TAILLIGHT || lights[0].getCapableModes().indexOf(AntPlus.LIGHT_MODE_FAST_FLASH) < 0) { return; }
        var t = radar.getRadarInfo();
        var vehicle = t != null && t[0].speed > 0;
        net.setTaillightsMode(vehicle ? AntPlus.LIGHT_MODE_FAST_FLASH : AntPlus.LIGHT_MODE_OFF);
        net.setTaillightsMode(AntPlus.LIGHT_MODE_RANDOM_FLASH); // not offered: ignored
        batt = net.getBatteryStatus(lights[0].identifier).batteryStatus;
    }
    function onUpdate(dc as Graphics.Dc) as Void {}
}`;
const lsim = new Sim({ bundle: { ...bundle, sources: [{ file: 'source/LightApp.mc', text: LIGHT_FIELD }], entry: 'LightApp' },
    device, fonts: fontSet, ride, ctx, images: new Map(),
    settings: { props: {}, night: false, weatherMode: 'none', wind: null, userFtp: null, layout: 0, field: 0, others: [] } });
const lightAt = (k) => { lsim.seek(k); const l = lsim.env.lights; return lsim.error ? `error ${lsim.error.message}` : `${l.state}/${l.mode}`; };
const lightSeen = [1, 310, 340, 1500, 1601, 1710].map(lightAt);
check('light network follows the radar, field sets the taillight', lightSeen.join(' ') === '2/0 2/7 2/0 0/6 2/0 2/7', lightSeen.join(' '));
const lv = lsim.view;
check('light network callbacks and battery', lv.listener.states >= 4 && lv.listener.updates >= 4 && lv.batt === 2,
    `${lv.listener.states} states, ${lv.listener.updates} updates, battery ${lv.batt}`);

// ------------------------------------------------------------ 4. server

const PORT = 8199;
const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, APPDATA: join(tmp, 'AppData'), XDG_CONFIG_HOME: join(tmp, '.config') };
const serverArgs = ['--port', String(PORT), SAMPLES];
// start.sh adds --open: the page cannot open in CI (no display), which the server reports and survives
const server = IS_WIN
    ? spawn(process.execPath, [join(ROOT, 'server.mjs'), ...serverArgs], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn('sh', [join(ROOT, 'start.sh'), ...serverArgs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
server.stdout.on('data', d => log += d);
server.stderr.on('data', d => log += d);

function get(path, host = `localhost:${PORT}`) {
    return new Promise((ok, fail) => {
        const r = request({ host: '127.0.0.1', port: PORT, path, headers: { Host: host } }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', d => body += d);
            res.on('end', () => ok({ status: res.statusCode, body }));
        });
        r.on('error', fail);
        r.end();
    });
}
let up = false;
for (let i = 0; i < 50 && !up; i++) {
    try { up = (await get('/api/env')).status === 200; } catch { await new Promise(r => setTimeout(r, 200)); }
}
check('server starts', up, up ? '' : log);
if (up) {
    const e = JSON.parse((await get('/api/env')).body);
    const version = /VERSION = '([^']+)'/.exec(readFileSync(join(ROOT, 'server.mjs'), 'utf8'))[1];
    check('version reported', e.version === version, e.version);
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    check('package.json has the same version', pkg.version === version, pkg.version);
    const expected = IS_WIN ? join(tmp, 'AppData', 'Garmin', 'ConnectIQ')
        : platform() === 'darwin' ? join(tmp, 'Library', 'Application Support', 'Garmin', 'ConnectIQ')
        : join(tmp, '.Garmin', 'ConnectIQ');
    check('default Connect IQ folder for this OS', resolve(e.ciq) === resolve(expected), e.ciq);
    check('no SDK found in an empty Connect IQ folder', e.sdk === null && e.ciqFound === false, JSON.stringify({ sdk: e.sdk, ciq: e.ciq }));
    const projects = JSON.parse((await get('/api/projects')).body);
    check('sample project found', JSON.stringify(projects).includes('example-field'));
    const setups = JSON.parse((await get('/api/setups')).body);
    check('sample setup found', JSON.stringify(setups).includes('example.mvlsim.json'));
    check('page served', /<title>MVL Sim<\/title>/.test((await get('/')).body));
    check('README served', (await get('/readme')).body.startsWith('# MVL Sim'));
    const fit = await get('/api/fit?path=' + encodeURIComponent(join(SAMPLES, 'sample-ride.fit')));
    check('FIT file served', fit.status === 200);
    check('foreign Host refused', (await get('/api/env', 'example.com')).status === 403);
}
server.kill();
await new Promise(r => setTimeout(r, 300));
try { rmSync(tmp, { recursive: true, force: true }); } catch { /* still in use on Windows */ }

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
