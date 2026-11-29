/**
 * Seamless geohash room roaming: tracks current/ahead_1/ahead_2 cells, pre-warms the
 * next BroadcastChannel room when the vehicle is < 15 s from the cell boundary, and
 * switches rooms once the position crosses the boundary.
 */
import { encodeGeohash, roamingRooms, secondsToCellExit, type LatLon } from '../core/geohash';
import type { RoamerRoomRole } from '../core/types';

export interface RoamerPosition {
  lat: number;
  lon: number;
  headingDeg: number;
  speedMps: number;
}

export interface RoamerState {
  current: string;
  ahead_1: string;
  ahead_2: string;
  secondsToExit: number;
  prewarmedRooms: string[];
  handovers: number;
  lastHandoverAt: number | null;
  joinedAhead1: boolean;
  joinedAhead2: boolean;
}

export interface GeohashRoamerOptions {
  getPosition: () => RoamerPosition;
  onEnterRoom: (room: string) => void;
  onPrewarmRoom: (room: string) => void;
  prewarmSeconds?: number;
}

const roleOf = (rooms: { current: string; ahead_1: string; ahead_2: string }): RoamerRoomRole[] => {
  const roles: RoamerRoomRole[] = ['current'];
  if (rooms.ahead_1 !== rooms.current) roles.push('ahead_1');
  if (rooms.ahead_2 !== rooms.current && rooms.ahead_2 !== rooms.ahead_1) roles.push('ahead_2');
  return roles;
};

export class GeohashRoamer {
  private state: RoamerState;
  private lastCurrent: string;
  private lastTick = 0;
  private readonly onEnterRoom: (room: string) => void;
  private readonly onPrewarmRoom: (room: string) => void;
  private readonly prewarmSeconds: number;

  constructor(private readonly options: GeohashRoamerOptions) {
    this.onEnterRoom = options.onEnterRoom;
    this.onPrewarmRoom = options.onPrewarmRoom;
    this.prewarmSeconds = options.prewarmSeconds ?? 15;
    const position = options.getPosition();
    const rooms = roamingRooms(position, position.headingDeg);
    this.lastCurrent = rooms.current;
    this.state = {
      ...rooms,
      secondsToExit: secondsToCellExit(position, position.headingDeg, position.speedMps),
      prewarmedRooms: [],
      handovers: 0,
      lastHandoverAt: null,
      joinedAhead1: false,
      joinedAhead2: false,
    };
  }

  get current(): RoamerState {
    return this.state;
  }

  /** Call at 1 Hz. Returns the updated roaming state. */
  tick(now = Date.now()): RoamerState {
    // Avoid duplicate work if the runtime accidentally ticks within 500 ms.
    if (now - this.lastTick < 500) return this.state;
    this.lastTick = now;
    const position = this.options.getPosition();
    const rooms = roamingRooms(position, position.headingDeg);
    const secondsToExit = secondsToCellExit(position, position.headingDeg, position.speedMps);
    const roles = roleOf(rooms);

    const prewarmedRooms = this.state.prewarmedRooms.filter((room) =>
      [rooms.current, rooms.ahead_1, rooms.ahead_2].includes(room),
    );
    if (secondsToExit <= this.prewarmSeconds) {
      for (const role of ['ahead_1', 'ahead_2'] as const) {
        const room = rooms[role];
        if (room !== rooms.current && !prewarmedRooms.includes(room)) {
          this.onPrewarmRoom(room);
          prewarmedRooms.push(room);
        }
      }
    }

    if (rooms.current !== this.lastCurrent) {
      this.lastCurrent = rooms.current;
      this.onEnterRoom(rooms.current);
      this.state.handovers++;
      this.state.lastHandoverAt = now;
      this.state.joinedAhead1 = roles.includes('ahead_1');
      this.state.joinedAhead2 = roles.includes('ahead_2');
    }

    this.state = {
      ...this.state,
      ...rooms,
      secondsToExit,
      prewarmedRooms,
    };
    return this.state;
  }

  /** Force a room calculation without waiting for the 1 Hz cadence. */
  snapshot(position?: RoamerPosition): RoamerState {
    const current = position ?? this.options.getPosition();
    const rooms = roamingRooms(current, current.headingDeg);
    return {
      ...this.state,
      ...rooms,
      secondsToExit: secondsToCellExit(current, current.headingDeg, current.speedMps),
    };
  }
}

/** Pure helper for tests and diagnostics: rooms + boundary countdown for a position. */
export function inspectRooms(position: LatLon & { headingDeg: number; speedMps: number }): {
  current: string;
  ahead: { ahead_1: string; ahead_2: string };
  secondsToExit: number;
  cell: string;
} {
  const rooms = roamingRooms(position, position.headingDeg);
  return {
    current: rooms.current,
    ahead: { ahead_1: rooms.ahead_1, ahead_2: rooms.ahead_2 },
    secondsToExit: secondsToCellExit(position, position.headingDeg, position.speedMps),
    cell: encodeGeohash(position.lat, position.lon, 6),
  };
}
