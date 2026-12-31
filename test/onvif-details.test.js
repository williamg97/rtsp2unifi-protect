import test from 'node:test';
import assert from 'node:assert/strict';

import { createServer } from '../src/onvif-server.js';
import { createLogger } from '../src/logger.js';
import { validCamera } from './helpers.js';

const logger = createLogger({ level: 'error' });

function localCamera(overrides = {}) {
    const camera = validCamera(overrides);
    delete camera.mac;
    camera.hostname = '127.0.0.1';
    camera.ports = { server: 0, rtsp: 8554, snapshot: 8580 };
    return camera;
}

async function soap(port, service, namespace, operation, args = '') {
    const body = `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:x="${namespace}"><s:Body><x:${operation}>${args}</x:${operation}></s:Body></s:Envelope>`;
    const response = await fetch(`http://127.0.0.1:${port}/onvif/${service}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/soap+xml' },
        body,
    });
    return { status: response.status, text: await response.text() };
}

test('discovery does not announce PTZ, and announces audio only when configured', () => {
    const plain = createServer(localCamera(), logger).discoveryScopes();
    assert.ok(!plain.some((scope) => scope.includes('/type/ptz')));
    assert.ok(!plain.some((scope) => scope.includes('audio')));
    assert.ok(plain.includes('onvif://www.onvif.org/type/video_encoder'));
    // Kept unchanged so existing adoptions still match.
    assert.ok(plain.includes('onvif://www.onvif.org/name/Cardinal'));

    const withAudio = createServer(localCamera({ audio: true }), logger).discoveryScopes();
    assert.ok(withAudio.includes('onvif://www.onvif.org/type/audio_encoder'));
});

test('manufacturer and model are configurable and reach device information and discovery', () => {
    const custom = createServer(localCamera({ manufacturer: 'Reolink', model: 'Baby Cam 1' }), logger);
    const info = custom.onvif.DeviceService.Device.GetDeviceInformation();
    assert.equal(info.Manufacturer, 'Reolink');
    assert.equal(info.Model, 'Baby Cam 1');
    const scopes = custom.discoveryScopes();
    assert.ok(scopes.includes('onvif://www.onvif.org/hardware/Reolink'));
    assert.ok(scopes.includes('onvif://www.onvif.org/name/Baby%20Cam%201'));
    assert.ok(!scopes.includes('onvif://www.onvif.org/name/Cardinal'));

    const defaults = createServer(localCamera(), logger).onvif.DeviceService.Device.GetDeviceInformation();
    assert.equal(defaults.Manufacturer, 'Onvif');
    assert.equal(defaults.Model, 'Cardinal');
});

test('no relay outputs are claimed', () => {
    const { Capabilities } = createServer(localCamera(), logger).onvif.DeviceService.Device.GetCapabilities({});
    assert.equal(Capabilities.Device.IO.RelayOutputs, 0);
    assert.equal(Capabilities.Extension, undefined);
});

test('DeviceIO lists the audio source when audio is advertised', () => {
    const device = createServer(localCamera({ audio: true }), logger).onvif.DeviceService.Device;
    assert.equal(device.GetCapabilities({}).Capabilities.Extension.DeviceIO.AudioSources, 1);
    assert.equal(device.GetCapabilities({ Category: 'Media' }).Capabilities.Extension, undefined);
});

test('the video encoder carries Multicast right before SessionTimeout', () => {
    const [profile] = createServer(localCamera(), logger).profiles;
    const keys = Object.keys(profile.VideoEncoderConfiguration);
    assert.equal(keys.indexOf('Multicast') + 1, keys.indexOf('SessionTimeout'));
});

test('GetCapabilities and GetProfiles serialize over SOAP', async (t) => {
    const server = createServer(localCamera({ audio: true }), logger);
    await server.startServer();
    t.after(() => server.close());
    const { port } = server.address();

    const capabilities = await soap(port, 'device_service', 'http://www.onvif.org/ver10/device/wsdl', 'GetCapabilities');
    assert.equal(capabilities.status, 200, capabilities.text.slice(0, 300));
    assert.match(capabilities.text, /AudioSources>1</);

    const profiles = await soap(port, 'media_service', 'http://www.onvif.org/ver10/media/wsdl', 'GetProfiles');
    assert.equal(profiles.status, 200, profiles.text.slice(0, 300));
    assert.match(profiles.text, /Multicast>/);
    assert.match(profiles.text, /Encoding>AAC</);
});

test('PTZ is advertised only with a ptz block', () => {
    const plain = createServer(localCamera({ audio: true }), logger);
    const device = plain.onvif.DeviceService.Device;
    assert.equal(device.GetCapabilities({}).Capabilities.PTZ, undefined);
    assert.deepEqual(device.GetCapabilities({ Category: 'PTZ' }).Capabilities, {});
    assert.equal(device.GetServices().Service.length, 2);
    assert.ok(plain.profiles.every((profile) => profile.PTZConfiguration === undefined));

    const ptz = createServer(localCamera({ audio: true, ptz: { topic: 'protect/front/ptz' } }), logger);
    const capabilities = ptz.onvif.DeviceService.Device.GetCapabilities({}).Capabilities;
    assert.equal(capabilities.PTZ.XAddr, 'http://127.0.0.1:0/onvif/ptz_service');
    // tt:Capabilities is a sequence: ..., Media, PTZ, Extension.
    assert.deepEqual(Object.keys(capabilities).slice(-3), ['Media', 'PTZ', 'Extension']);
    assert.deepEqual(Object.keys(ptz.onvif.DeviceService.Device.GetCapabilities({ Category: 'PTZ' }).Capabilities), ['PTZ']);
    assert.deepEqual(ptz.onvif.DeviceService.Device.GetServices().Service.at(-1), {
        Namespace: 'http://www.onvif.org/ver20/ptz/wsdl',
        XAddr: 'http://127.0.0.1:0/onvif/ptz_service',
        Version: { Major: 2, Minor: 5 },
    });
    assert.ok(ptz.discoveryScopes().includes('onvif://www.onvif.org/type/ptz'));
    for (const profile of ptz.profiles) {
        // tt:Profile is a sequence: ..., AudioEncoderConfiguration, VideoAnalyticsConfiguration, PTZConfiguration.
        assert.equal(Object.keys(profile).at(-1), 'PTZConfiguration');
        assert.equal(profile.PTZConfiguration.UseCount, 2);
    }
});

test('PTZ serializes over SOAP and its moves reach the publisher', async (t) => {
    const published = [];
    const server = createServer(localCamera({ ptz: { topic: 'protect/front/ptz', maxSteps: 1 } }), logger, {
        publish: (topic, payload) => published.push(`${topic} ${payload}`),
    });
    await server.startServer();
    t.after(() => server.close());
    const { port } = server.address();

    const capabilities = await soap(port, 'device_service', 'http://www.onvif.org/ver10/device/wsdl', 'GetCapabilities');
    assert.match(capabilities.text, /PTZ><[^>]*XAddr>http:\/\/127\.0\.0\.1:\d+\/onvif\/ptz_service</);

    const profiles = await soap(port, 'media_service', 'http://www.onvif.org/ver10/media/wsdl', 'GetProfiles');
    assert.equal(profiles.status, 200, profiles.text.slice(0, 300));
    assert.match(profiles.text, /PTZConfiguration token="ptz_config_token">.*NodeToken>ptz_node_token<.*DefaultPTZTimeout>PT1S</);

    const move = await fetch(`http://127.0.0.1:${port}/onvif/ptz_service`, {
        method: 'POST',
        body: '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema">'
            + '<s:Body><tptz:ContinuousMove><tptz:Velocity><tt:PanTilt x="0" y="-1"/></tptz:Velocity></tptz:ContinuousMove></s:Body></s:Envelope>',
    });
    assert.equal(move.status, 200);
    assert.deepEqual(published, ['protect/front/ptz down']);
});

test('without a ptz block the PTZ path does not exist', async (t) => {
    const server = createServer(localCamera(), logger);
    await server.startServer();
    t.after(() => server.close());
    const response = await fetch(`http://127.0.0.1:${server.address().port}/onvif/ptz_service`, { method: 'POST', body: '<x/>' });
    assert.equal(response.status, 404);
});

test('a ptz camera answers GetCapabilities with a Category over SOAP', async (t) => {
    const DEVICE = 'http://www.onvif.org/ver10/device/wsdl';
    const capabilities = async (camera, category) => {
        const server = createServer(localCamera(camera), logger);
        await server.startServer();
        t.after(() => server.close());
        return (await soap(server.address().port, 'device_service', DEVICE, 'GetCapabilities', `<x:Category>${category}</x:Category>`)).text;
    };

    const ptzOnly = await capabilities({ ptz: { topic: 'protect/front/ptz' } }, 'PTZ');
    assert.match(ptzOnly, /PTZ><[^>]*XAddr>[^<]*ptz_service</);
    assert.doesNotMatch(ptzOnly, /media_service/);

    const all = await capabilities({ ptz: { topic: 'protect/front/ptz' } }, 'All');
    assert.match(all, /media_service.*ptz_service/);

    // node-soap hands Category over as a list, which 2.2.2 answers with empty capabilities; unchanged without ptz.
    assert.match(await capabilities({}, 'All'), /Capabilities><\/[^>]*Capabilities>/);
});
