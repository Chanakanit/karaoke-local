import { io, type Socket } from 'socket.io-client';
import type { PlayerTelemetry, StateSyncPayload } from '@/types';

let socketInstance: Socket | null = null;
let lastStateSync: StateSyncPayload | null = null;
let lastTelemetry: PlayerTelemetry | null = null;

export function getSocket(): Socket {
  if (!socketInstance) {
    socketInstance = io({
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
    });

    // Capture initial state:sync & telemetry synchronously before React effects mount
    // (prevents dropping fast localhost packets during React lazy/StrictMode mount)
    socketInstance.on('state:sync', (payload: StateSyncPayload) => {
      lastStateSync = payload;
    });

    socketInstance.on('player:telemetry', (payload: PlayerTelemetry) => {
      lastTelemetry = payload;
    });
  }
  return socketInstance;
}

export function getLastSyncedState(): StateSyncPayload | null {
  return lastStateSync;
}

export function getLastTelemetry(): PlayerTelemetry | null {
  return lastTelemetry;
}
