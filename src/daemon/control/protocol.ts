import type { DaemonRuntimeState } from '../runtime.js';
import type { CompactionMode } from '../../compaction-mode.js';

export interface SerializedControlRequest {
  id: number;
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body?: string;
}

export interface SerializedControlResponse {
  id: number;
  status: number;
  headers: Array<[string, string]>;
  body: string;
}

export type ControlWorkerCommand =
  | {
      type: 'start';
      socketPath: string;
      runtime: DaemonRuntimeState;
      nativeCompactionCapable: boolean;
      compactionMode: CompactionMode;
    }
  | { type: 'response'; response: SerializedControlResponse }
  | { type: 'native-compaction-capability'; capable: boolean }
  | { type: 'close' };

export type ControlWorkerEvent =
  | { type: 'ready' }
  | { type: 'request'; request: SerializedControlRequest }
  | { type: 'closed' }
  | { type: 'failed'; message: string };
