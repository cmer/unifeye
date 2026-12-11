/**
 * Everything Unifeye needs from UniFi Protect, and nothing else. The contract is read-only:
 * there is no method that changes camera settings, recordings, retention, events or Protect users.
 * `mock.ts` and `unifi.ts` both implement it, so the application never knows which one it has.
 */
export type EventType =
  | "motion" | "person" | "vehicle" | "package" | "animal" | "face" | "licensePlate" | "ring" | "loiter"
  | "siren" | "smokeAlarm" | "coAlarm" | "glassBreak" | "burglarAlarm" | "babyCry" | "bark" | "speech" | "carHorn"
  /** A sound the recorder named in a way Unifeye does not know. As a filter: any sound. */
  | "audio"
  | "other";
/**
 * Every type, most telling first. An event's main type is the first of its types in this order, so
 * an alarm wins over a person, and a person over the lingering that goes with it.
 */
export const EVENT_TYPES: EventType[] = [
  "ring", "smokeAlarm", "coAlarm", "glassBreak", "burglarAlarm", "siren", "licensePlate", "face", "package", "person", "vehicle", "animal",
  "babyCry", "bark", "speech", "carHorn", "audio", "loiter", "motion", "other",
];
/** The kinds of sound, plus `audio` for one the recorder named in a way Unifeye does not know. */
export const SOUND_TYPES: EventType[] = ["siren", "smokeAlarm", "coAlarm", "glassBreak", "burglarAlarm", "babyCry", "bark", "speech", "carHorn", "audio"];
const RANK = new Map(EVENT_TYPES.map((t, i) => [t, i]));
/** An event's types without repeats, most telling first; `other` when there are none. */
export function eventKinds(types: Iterable<EventType>): { type: EventType; types: EventType[] } {
  const list = [...new Set(types)].sort((a, b) => RANK.get(a)! - RANK.get(b)!);
  if (!list.length) list.push("other");
  return { type: list[0], types: list };
}
/** Whether an event with these types passes a filter. `audio` in the filter stands for any sound. */
export function eventMatches(types: EventType[], wanted: EventType[] | undefined): boolean {
  if (!wanted?.length) return true;
  const want = new Set(wanted.includes("audio") ? [...wanted, ...SOUND_TYPES] : wanted);
  return types.some((t) => want.has(t));
}

export interface ProtectCamera {
  protectId: string;
  name: string;
  online: boolean;
  model?: string;
  /** Detection types this camera can report. Used to tell "unsupported" apart from "no results". */
  eventTypes: EventType[];
  /** Streams that are already enabled on the camera. Unifeye never enables one itself. */
  streams: { quality: "high" | "medium" | "low"; width: number; height: number; codec?: string }[];
  /** Outer bounds of what the recorder holds for this camera, when known. */
  recordingStartMs?: number;
  recordingEndMs?: number;
  /** A camera made by someone other than Ubiquiti, whose video Unifeye can also pull from the camera itself. */
  direct?: boolean;
}
/** The login Unifeye uses to read video from a camera directly. Server-side only. */
export interface CameraLogin { username: string; password: string }
/** Why reading a camera directly did not work, or what it sends when it did. */
export type DirectCheck =
  | { ok: true; video: string; audio: string | null }
  | { ok: false; reason: "unsupported" | "unreachable" | "login" | "no_stream" | "video_format"; detail?: string };
export interface ProtectEvent {
  id: string;
  protectCameraId: string;
  /** The main type: the first of `types`. */
  type: EventType;
  /** Everything the recorder detected in this event, most telling first. Never empty. */
  types: EventType[];
  startMs: number;
  endMs: number | null;
  hasThumbnail: boolean;
}
export type LiveSource =
  /**
   * An RTSP(S) URL that MediaMTX pulls on demand. Contains upstream credentials or secrets: server-side only.
   * `retimeAudio`: the stream may carry sound whose timestamps browsers cannot play (Protect stamps
   * its audio packets in milliseconds against a 16 or 48 kHz clock), so the relay re-encodes the
   * sound with timestamps rebuilt from the sample count. Video is passed through untouched.
   */
  | { kind: "rtsp"; url: string; tlsFingerprint?: string; retimeAudio?: boolean }
  /** A command MediaMTX runs on demand to publish into the path (used by the mock adapter). */
  | { kind: "command"; command: string };
export interface RecordingRanges {
  ranges: [startMs: number, endMs: number][];
  /** `exact`: gaps are known. `bounds`: only the outer limits are known; gaps surface when a seek fails. */
  precision: "exact" | "bounds";
}
export interface AdapterHealth {
  mode: "mock" | "real";
  state: "connected" | "connecting" | "down";
  lastOkAt: number | null;
  lastError: string | null;
  protectVersion: string | null;
}
export interface EventQuery {
  protectCameraIds: string[];
  fromMs: number;
  toMs: number;
  types?: EventType[];
  limit: number;
}
/** An IANA time zone name the runtime understands, or null. */
export function validZone(tz: unknown): string | null {
  if (typeof tz !== "string" || !tz || tz.length > 64) return null;
  try { return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone; } catch { return null; }
}
export class ProtectUnavailableError extends Error {}
export class NoRecordingError extends Error { override name = "NoRecordingError"; }
/**
 * The recorder answered an export with a server error, a timeout or "too many requests" (`status`).
 * Unlike NoRecordingError, this says nothing about what was recorded, so it is worth trying again.
 */
export class RecorderBusyError extends ProtectUnavailableError {
  override name = "RecorderBusyError";
  constructor(readonly status: number) { super(`recorder answered ${status}`); }
}
// Matched by name as well, because the server bundles these modules more than once.
export const isNoRecording = (e: unknown) => e instanceof NoRecordingError || (e as Error)?.name === "NoRecordingError";
export const isRecorderBusy = (e: unknown) => e instanceof RecorderBusyError || (e as Error)?.name === "RecorderBusyError";

export interface ProtectAdapter {
  readonly mode: "mock" | "real";
  readonly nvrId: string;
  connect(): Promise<void>;
  close(): Promise<void>;
  health(): AdapterHealth;
  /** The recorder's own time zone (IANA name, as on the clock it stamps on video), or null until known. */
  timeZone(): string | null;
  listCameras(): Promise<ProtectCamera[]>;
  /** Protect ids of cameras writing video to the recorder at this moment (continuous, motion or schedule). */
  recordingNow(): Promise<string[]>;
  /** JPEG. `atMs` requests a still from the recording near that time, where supported. */
  snapshot(protectCameraId: string, opts?: { width?: number; atMs?: number; signal?: AbortSignal }): Promise<Buffer>;
  liveSource(protectCameraId: string, quality: "wall" | "focus"): Promise<LiveSource | null>;
  /**
   * The same live video read from the camera itself rather than re-streamed by the recorder, for
   * cameras with `direct`. Null when the camera does not offer it or is offline. Never changes the camera.
   */
  directSource(protectCameraId: string, quality: "wall" | "focus", login: CameraLogin): Promise<LiveSource | null>;
  /** Asks the camera to describe its streams with this login (no video is read). Used before turning direct video on. */
  checkDirect(protectCameraId: string, login: CameraLogin): Promise<DirectCheck>;
  recordingRanges(protectCameraId: string, fromMs: number, toMs: number): Promise<RecordingRanges>;
  /**
   * What the recorder lists as recorded for one channel ("focus": high, "wall": low) around
   * [fromMs, toMs): segments, each from the first keyframe of a recorded run to its last keyframe,
   * with short gaps inside left out. Null when the recorder doesn't offer the list.
   */
  recordedSegments(protectCameraId: string, fromMs: number, toMs: number, quality: "wall" | "focus", signal?: AbortSignal): Promise<[number, number][] | null>;
  /**
   * Writes an MP4 covering [startMs, endMs) to `destPath`: the recorder's GOPs joined, starting with
   * the last keyframe at or before `startMs`. Throws NoRecordingError when nothing was recorded.
   */
  exportClip(protectCameraId: string, startMs: number, endMs: number, destPath: string, opts?: { quality?: "wall" | "focus"; signal?: AbortSignal }): Promise<void>;
  /**
   * The recorder's wall-clock ms for the keyframe of each GOP that `exportClip` of the same channel
   * and stretch holds, in the same order. The low channel's follow the camera closely; the high
   * channel's run late by a varying amount (see `placement/stamped.ts`). Null when the recorder
   * cannot say. Left out by an adapter that has no such times.
   */
  recordedStamps?(protectCameraId: string, startMs: number, endMs: number, quality: "wall" | "focus", signal?: AbortSignal): Promise<number[] | null>;
  /** Whether the camera records in adaptive mode (high resolution around motion, low otherwise), or null when unknown. */
  isAdaptive?(protectCameraId: string): boolean | null;
  /** Newest first. The caller has already reduced `protectCameraIds` to authorized cameras. */
  listEvents(q: EventQuery): Promise<ProtectEvent[]>;
  getEvent(id: string): Promise<ProtectEvent | null>;
  eventThumbnail(id: string, signal?: AbortSignal): Promise<Buffer | null>;
  /** Live events. Returns an unsubscribe function. Must resynchronize after reconnects without duplicating ids. */
  subscribeEvents(cb: (e: ProtectEvent) => void): () => void;
}
