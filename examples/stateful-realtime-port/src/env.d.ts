import type {
  SimulatedDurableObjectNamespace,
  SimulatedKV,
  SimulatedQueue,
  SimulatedR2,
} from '../../../src/verifier/simulator.ts';

export interface Env {
  ROOMS: SimulatedDurableObjectNamespace;
  EVENTS: SimulatedQueue;
  TRANSCRIPTS: SimulatedR2;
  METADATA: SimulatedKV;
  SERVICE_NAME: string;
}
