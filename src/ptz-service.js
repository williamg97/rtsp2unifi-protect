import xml2js from 'xml2js';

import { escapeXml } from './event-service.js';

/**
 * Onvif PTZ service for cameras that move in steps and are driven over MQTT.
 *
 * ContinuousMove publishes `left`, `right`, `up` or `down` at once and again
 * every `repeatMs` until Stop, at most `maxSteps` times; RelativeMove is one
 * step, GotoHomePosition publishes `home` and GotoPreset `preset:<token>`.
 * There is no position feedback, so GetStatus always reports 0/0 and
 * AbsoluteMove is refused. Hand-written like the event service.
 */

export const PTZ_PATH = '/onvif/ptz_service';
export const PTZ_NAMESPACE = 'http://www.onvif.org/ver20/ptz/wsdl';
export const PTZ_DEFAULTS = Object.freeze({ repeatMs: 700, maxSteps: 8 });

const NODE_TOKEN = 'ptz_node_token';
const SPACES = 'http://www.onvif.org/ver10/tptz/PanTiltSpaces';
const MAX_BODY_BYTES = 64 * 1024;

const NAMESPACES = [
    'xmlns:env="http://www.w3.org/2003/05/soap-envelope"',
    `xmlns:tptz="${PTZ_NAMESPACE}"`,
    'xmlns:tt="http://www.onvif.org/ver10/schema"',
    'xmlns:ter="http://www.onvif.org/ver10/error"',
].join(' ');

const RANGE = '<tt:XRange><tt:Min>-1</tt:Min><tt:Max>1</tt:Max></tt:XRange><tt:YRange><tt:Min>-1</tt:Min><tt:Max>1</tt:Max></tt:YRange>';
const SPACES_XML = `<tt:RelativePanTiltTranslationSpace><tt:URI>${SPACES}/TranslationGenericSpace</tt:URI>${RANGE}</tt:RelativePanTiltTranslationSpace>`
    + `<tt:ContinuousPanTiltVelocitySpace><tt:URI>${SPACES}/VelocityGenericSpace</tt:URI>${RANGE}</tt:ContinuousPanTiltVelocitySpace>`;
const NODE_XML = `<tptz:PTZNode token="${NODE_TOKEN}" FixedHomePosition="true"><tt:Name>PTZ</tt:Name>`
    + `<tt:SupportedPTZSpaces>${SPACES_XML}</tt:SupportedPTZSpaces>`
    + '<tt:MaximumNumberOfPresets>0</tt:MaximumNumberOfPresets><tt:HomeSupported>true</tt:HomeSupported></tptz:PTZNode>';

/** tt:PTZConfiguration as node-soap serializes it; the media profiles carry the same object. */
export function ptzConfiguration(ptz, useCount) {
    const { repeatMs, maxSteps } = { ...PTZ_DEFAULTS, ...ptz };
    return {
        attributes: { token: 'ptz_config_token' },
        Name: 'PTZ',
        UseCount: useCount,
        NodeToken: NODE_TOKEN,
        DefaultRelativePanTiltTranslationSpace: `${SPACES}/TranslationGenericSpace`,
        DefaultContinuousPanTiltVelocitySpace: `${SPACES}/VelocityGenericSpace`,
        DefaultPTZTimeout: `PT${Math.ceil((repeatMs * maxSteps) / 1000)}S`,
    };
}

/** The dominant axis of an Onvif vector: +x is right, +y is up. */
function direction(vector) {
    const x = Number(vector?.PanTilt?.$?.x) || 0;
    const y = Number(vector?.PanTilt?.$?.y) || 0;
    if (x === 0 && y === 0) return null;
    if (Math.abs(x) >= Math.abs(y)) return x > 0 ? 'right' : 'left';
    return y > 0 ? 'up' : 'down';
}

class SoapFault extends Error {
    constructor(status, code, subcode, reason) {
        super(reason);
        this.status = status;
        this.code = code;
        this.subcode = subcode;
    }
}

export class PtzService {
    #ptz;
    #configuration;
    #publish;
    #logger;
    #timer = null;
    #direction = null;

    /**
     * @param {object} options
     * @param {{ topic: string, repeatMs?: number, maxSteps?: number }} options.ptz
     * @param {number} options.useCount number of media profiles using the configuration
     * @param {(topic: string, payload: string) => void} options.publish
     */
    constructor({ ptz, useCount, publish, logger }) {
        this.#ptz = { ...PTZ_DEFAULTS, ...ptz };
        this.#configuration = ptzConfiguration(ptz, useCount);
        this.#publish = (payload) => {
            logger.debug(`PTZ publishes ${payload}`);
            publish(ptz.topic, payload);
        };
        this.#logger = logger;
    }

    get moving() {
        return this.#timer !== null;
    }

    async handle(request, response) {
        try {
            if (request.method !== 'POST') {
                response.writeHead(405, { Allow: 'POST', 'Content-Type': 'text/plain' });
                response.end('405 Method Not Allowed\n');
                return;
            }
            const body = await this.#parse(await this.#readBody(request));
            const operation = Object.keys(body).find((key) => key !== '$') ?? 'unknown';
            this.#logger[operation === 'GetStatus' ? 'debug' : 'info'](`PTZ ${operation}`);
            const result = this.#dispatch(operation, body[operation] ?? {});
            this.#send(response, 200, `<tptz:${operation}Response>${result}</tptz:${operation}Response>`);
        } catch (error) {
            const fault = error instanceof SoapFault ? error : new SoapFault(500, 'env:Receiver', 'ter:Action', 'Internal error');
            if (fault !== error) this.#logger.error(`PTZ request failed: ${error.message}`);
            this.#send(response, fault.status, '<env:Fault>'
                + `<env:Code><env:Value>${fault.code}</env:Value><env:Subcode><env:Value>${fault.subcode}</env:Value></env:Subcode></env:Code>`
                + `<env:Reason><env:Text xml:lang="en">${escapeXml(fault.message)}</env:Text></env:Reason></env:Fault>`);
        }
    }

    close() {
        this.#stop();
    }

    #dispatch(operation, args) {
        switch (operation) {
            case 'GetServiceCapabilities':
                return '<tptz:Capabilities EFlip="false" Reverse="false" GetCompatibleConfigurations="false" MoveStatus="true" StatusPosition="false"/>';
            case 'GetNodes':
            case 'GetNode':
                return NODE_XML;
            case 'GetConfigurations':
            case 'GetConfiguration':
                return this.#configurationXml();
            case 'GetConfigurationOptions':
                return `<tptz:PTZConfigurationOptions><tt:Spaces>${SPACES_XML}</tt:Spaces>`
                    + `<tt:PTZTimeout><tt:Min>PT1S</tt:Min><tt:Max>${this.#configuration.DefaultPTZTimeout}</tt:Max></tt:PTZTimeout></tptz:PTZConfigurationOptions>`;
            case 'GetStatus':
                return `<tptz:PTZStatus><tt:Position><tt:PanTilt x="0" y="0" space="${SPACES}/PositionGenericSpace"/></tt:Position>`
                    + `<tt:MoveStatus><tt:PanTilt>${this.moving ? 'MOVING' : 'IDLE'}</tt:PanTilt></tt:MoveStatus>`
                    + `<tt:UtcTime>${new Date().toISOString()}</tt:UtcTime></tptz:PTZStatus>`;
            case 'GetPresets':
                return '';
            case 'ContinuousMove':
                return this.#move(direction(args.Velocity), this.#ptz.maxSteps);
            case 'RelativeMove':
                return this.#move(direction(args.Translation), 1);
            case 'Stop':
                return this.#stop();
            case 'GotoHomePosition':
                return this.#goto('home');
            case 'GotoPreset': {
                const token = typeof args.PresetToken === 'string' ? args.PresetToken.trim() : '';
                if (!/^[\w-]{1,32}$/.test(token)) throw new SoapFault(400, 'env:Sender', 'ter:NoToken', 'Unknown preset token');
                return this.#goto(`preset:${token}`);
            }
            default:
                throw new SoapFault(500, 'env:Receiver', 'ter:ActionNotSupported', `${operation} is not supported`);
        }
    }

    /** One step now, then one every repeatMs until Stop or `steps` are sent. */
    #move(payload, steps) {
        // UniFi Protect sends each ContinuousMove three or four times within a tenth of a second.
        if (payload && steps > 1 && payload === this.#direction) return '';
        this.#stop();
        if (!payload) return '';
        this.#publish(payload);
        let sent = 1;
        if (steps > 1) {
            this.#direction = payload;
            this.#timer = setInterval(() => {
                this.#publish(payload);
                if (++sent >= steps) this.#stop();
            }, this.#ptz.repeatMs);
            this.#timer.unref?.();
        }
        return '';
    }

    #goto(payload) {
        this.#stop();
        this.#publish(payload);
        return '';
    }

    #stop() {
        clearInterval(this.#timer);
        this.#timer = null;
        this.#direction = null;
        return '';
    }

    #configurationXml() {
        const { attributes, ...elements } = this.#configuration;
        return `<tptz:PTZConfiguration token="${attributes.token}">`
            + Object.entries(elements).map(([name, value]) => `<tt:${name}>${value}</tt:${name}>`).join('')
            + '</tptz:PTZConfiguration>';
    }

    #readBody(request) {
        return new Promise((resolve, reject) => {
            const chunks = [];
            let size = 0;
            request.on('data', (chunk) => {
                size += chunk.length;
                if (size > MAX_BODY_BYTES) {
                    request.pause();
                    reject(new SoapFault(413, 'env:Sender', 'ter:InvalidArgVal', `Request larger than ${MAX_BODY_BYTES} bytes`));
                    return;
                }
                chunks.push(chunk);
            });
            request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            request.on('error', reject);
        });
    }

    async #parse(xml) {
        let document;
        try {
            document = await xml2js.parseStringPromise(xml, {
                explicitArray: false,
                tagNameProcessors: [xml2js.processors.stripPrefix],
            });
        } catch {
            throw new SoapFault(400, 'env:Sender', 'ter:WellFormed', 'Malformed XML');
        }
        const body = document?.Envelope?.Body;
        if (typeof body !== 'object' || body === null) throw new SoapFault(400, 'env:Sender', 'ter:WellFormed', 'Not a SOAP envelope');
        return body;
    }

    #send(response, status, body) {
        const xml = `<?xml version="1.0" encoding="UTF-8"?><env:Envelope ${NAMESPACES}><env:Body>${body}</env:Body></env:Envelope>`;
        response.writeHead(status, {
            'Content-Type': 'application/soap+xml; charset=utf-8',
            'Content-Length': Buffer.byteLength(xml),
        });
        response.end(xml);
    }
}
