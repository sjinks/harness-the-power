import { VireonixGateway } from '../gateways/vireonix.js';
import type { BuiltinPlugin } from './registry.js';

/** No discovery, credentials or other runtime services are needed to compose this plugin. */
export function createVireonixPlugin(): BuiltinPlugin {
    return {
        id: 'htp.vireonix',
        modelGateways: [new VireonixGateway()],
    };
}
