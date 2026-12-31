import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { PtzService, PTZ_PATH, ptzConfiguration } from '../src/ptz-service.js';

const PTZ_NS = 'http://www.onvif.org/ver20/ptz/wsdl';

async function post(url, body) {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/soap+xml' },
        body: `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tptz="${PTZ_NS}" xmlns:tt="http://www.onvif.org/ver10/schema"><s:Body>${body}</s:Body></s:Envelope>`,
    });
    return { status: response.status, text: await response.text() };
}

const move = (operation, vector, x, y) => `<tptz:${operation}><tptz:ProfileToken>main_stream</tptz:ProfileToken>`
    + `<tptz:${vector}><tt:PanTilt x="${x}" y="${y}"/></tptz:${vector}></tptz:${operation}>`;
const continuous = (x, y) => move('ContinuousMove', 'Velocity', x, y);
const STOP = '<tptz:Stop><tptz:ProfileToken>main_stream</tptz:ProfileToken></tptz:Stop>';

/** A PtzService on its own HTTP server, with mocked intervals and recorded publishes and log lines. */
async function standalone(t, ptz = {}) {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const published = [];
    const logged = [];
    const service = new PtzService({
        ptz: { topic: 'protect/front/ptz', repeatMs: 100, maxSteps: 3, ...ptz },
        useCount: 2,
        publish: (topic, payload) => published.push(`${topic} ${payload}`),
        logger: { info: (message) => logged.push(message), debug() {}, error() {} },
    });
    const server = http.createServer((request, response) => service.handle(request, response));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        service.close();
        return new Promise((resolve) => server.close(resolve));
    });
    return { service, published, logged, url: `http://127.0.0.1:${server.address().port}${PTZ_PATH}` };
}

test('describes one pan/tilt node and its configuration', async (t) => {
    const { url } = await standalone(t);
    const answers = {};
    for (const operation of ['GetServiceCapabilities', 'GetNodes', 'GetNode', 'GetConfigurations', 'GetConfiguration', 'GetConfigurationOptions', 'GetStatus', 'GetPresets']) {
        const { status, text } = await post(url, `<tptz:${operation}/>`);
        assert.equal(status, 200, operation);
        assert.match(text, new RegExp(`<tptz:${operation}Response[ >/]`), operation);
        answers[operation] = text;
    }

    assert.match(answers.GetNodes, /<tptz:PTZNode token="ptz_node_token"/);
    assert.match(answers.GetNode, /VelocityGenericSpace/);
    assert.match(answers.GetConfigurations, /<tptz:PTZConfiguration token="ptz_config_token"><tt:Name>PTZ<\/tt:Name><tt:UseCount>2<\/tt:UseCount><tt:NodeToken>ptz_node_token</);
    assert.match(answers.GetConfiguration, /<tt:DefaultPTZTimeout>PT1S</);
    assert.match(answers.GetConfigurationOptions, /<tt:PTZTimeout>/);
    assert.match(answers.GetStatus, /<tt:PanTilt x="0" y="0"[^>]*\/>.*<tt:PanTilt>IDLE</);
    assert.doesNotMatch(answers.GetPresets, /Preset token/);
    assert.doesNotMatch(answers.GetNodes, /Zoom/);
});

test('ptzConfiguration applies the defaults: 700 ms, 8 steps', () => {
    assert.equal(ptzConfiguration({ topic: 't' }, 1).DefaultPTZTimeout, 'PT6S');
});

test('ContinuousMove publishes at once, repeats until Stop', async (t) => {
    const { url, published, service } = await standalone(t, { maxSteps: 10 });

    const { status, text } = await post(url, continuous(0.5, 0.2));
    assert.equal(status, 200);
    assert.match(text, /<tptz:ContinuousMoveResponse/);
    assert.deepEqual(published, ['protect/front/ptz right']);
    assert.match((await post(url, '<tptz:GetStatus/>')).text, /<tt:PanTilt>MOVING</);

    t.mock.timers.tick(250);
    assert.equal(published.length, 3);

    assert.match((await post(url, STOP)).text, /<tptz:StopResponse/);
    t.mock.timers.tick(1000);
    assert.equal(published.length, 3);
    assert.ok(published.every((line) => line === 'protect/front/ptz right'));
    assert.equal(service.moving, false);
});

test('a repeated ContinuousMove in the direction already moving does not step again', async (t) => {
    const { url, published } = await standalone(t, { maxSteps: 10 });
    await post(url, continuous(1, 0));
    await post(url, continuous(1, 0));
    await post(url, continuous(0.5, 0));
    assert.deepEqual(published, ['protect/front/ptz right']);

    t.mock.timers.tick(100);
    assert.equal(published.length, 2);
});

test('ContinuousMove stops by itself after maxSteps', async (t) => {
    const { url, published, service } = await standalone(t);
    await post(url, continuous(-1, 0));
    t.mock.timers.tick(5000);
    assert.deepEqual(published, Array(3).fill('protect/front/ptz left'));
    assert.equal(service.moving, false);
});

test('maxSteps 1 sends a single step', async (t) => {
    const { url, published } = await standalone(t, { maxSteps: 1 });
    await post(url, continuous(1, 0));
    t.mock.timers.tick(5000);
    assert.equal(published.length, 1);
});

test('only the dominant axis moves, and a new move replaces the running one', async (t) => {
    const { url, published, service } = await standalone(t);
    await post(url, continuous(0.1, -0.9));
    await post(url, continuous(0, 1));
    await post(url, continuous(-0.3, 0.3));
    t.mock.timers.tick(100);
    assert.deepEqual(published.map((line) => line.split(' ')[1]), ['down', 'up', 'left', 'left']);

    await post(url, continuous(0, 0));
    assert.equal(service.moving, false);
    assert.equal(published.length, 4);
});

test('RelativeMove is one step, home and presets are passed on', async (t) => {
    const { url, published } = await standalone(t);
    await post(url, move('RelativeMove', 'Translation', 0, 0.1));
    t.mock.timers.tick(5000);
    await post(url, '<tptz:GotoHomePosition><tptz:ProfileToken>main_stream</tptz:ProfileToken></tptz:GotoHomePosition>');
    const preset = await post(url, '<tptz:GotoPreset><tptz:ProfileToken>main_stream</tptz:ProfileToken><tptz:PresetToken>3</tptz:PresetToken></tptz:GotoPreset>');
    assert.match(preset.text, /<tptz:GotoPresetResponse/);
    assert.deepEqual(published.map((line) => line.split(' ')[1]), ['up', 'home', 'preset:3']);

    const bad = await post(url, '<tptz:GotoPreset><tptz:PresetToken>a b/#</tptz:PresetToken></tptz:GotoPreset>');
    assert.equal(bad.status, 400);
    assert.match(bad.text, /ter:NoToken/);
    assert.equal(published.length, 3);
});

test('AbsoluteMove and unknown operations are refused', async (t) => {
    const { url, published } = await standalone(t);
    for (const operation of ['AbsoluteMove', 'SetPreset']) {
        const { status, text } = await post(url, `<tptz:${operation}/>`);
        assert.equal(status, 500, operation);
        assert.match(text, /ter:ActionNotSupported/);
    }
    assert.deepEqual(published, []);
});

test('logs the name of every operation, one line each', async (t) => {
    const { url, logged } = await standalone(t);
    await post(url, '<tptz:GetNodes/>');
    await post(url, continuous(1, 0));
    await post(url, STOP);
    await post(url, '<tptz:AbsoluteMove/>');
    assert.deepEqual(logged, ['PTZ GetNodes', 'PTZ ContinuousMove', 'PTZ Stop', 'PTZ AbsoluteMove']);
});

test('GetStatus, which UniFi Protect polls every second, stays out of the info log', async (t) => {
    const { url, logged } = await standalone(t);
    await post(url, '<tptz:GetStatus/>');
    assert.deepEqual(logged, []);
});

test('refuses GET and malformed requests', async (t) => {
    const { url } = await standalone(t);
    assert.equal((await fetch(url)).status, 405);
    const malformed = await fetch(url, { method: 'POST', body: '<not-xml' });
    assert.equal(malformed.status, 400);
    assert.match(await malformed.text(), /ter:WellFormed/);
});
