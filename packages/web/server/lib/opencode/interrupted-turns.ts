import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { loadSqliteOpener, type SqliteConnection } from '../message-search/sqlite.js';
import { isRecord } from '../shared/object-guards.js';
import type { JsonValue } from '../shared/json-values.js';
import { unwrapOpenCodeResponse } from './response-envelope.js';

const turnSchema = z.object({
  sessionId: z.string().min(1),
  startedAt: z.number(),
  sequence: z.number().int().nonnegative(),
  consumed: z.union([z.literal(0), z.literal(1)]),
});
export type InterruptedTurn = z.infer<typeof turnSchema>;
const terminal = new Set([
  'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'session.archived', 'session.deleted',
]);
const endsTurn = (event: { type: string; data?: unknown }) =>
  terminal.has(event.type) && !(event.type === 'session.execution.interrupted'
    && isRecord(event.data) && event.data.reason === 'shutdown');
const sessionSchema = z.object({
  id: z.string(),
  time: z.object({
    busy: z.number().nullish(),
    idle: z.number().nullish(),
    archived: z.number().nullish(),
  }),
});

export function createInterruptedTurns(file: string, warn = console.warn) {
  let database: SqliteConnection | undefined;
  const startup = new Map<string, InterruptedTurn>();
  try {
    const open = loadSqliteOpener();
    if (!open) throw new Error('SQLite is unavailable');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    database = open(file);
    database.exec(`PRAGMA busy_timeout = 250;
      CREATE TABLE IF NOT EXISTS interrupted_turn (
        sessionId TEXT PRIMARY KEY, startedAt INTEGER NOT NULL, sequence INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0
      )`);
    for (const row of database.all('SELECT * FROM interrupted_turn WHERE consumed = 0')) {
      const turn = turnSchema.safeParse(row);
      if (turn.success) startup.set(turn.data.sessionId, turn.data);
    }
  } catch (error) {
    database?.close();
    database = undefined;
    warn('[turn-recovery] could not open interrupted turns', error);
  }
  const useDatabase = <T,>(work: (db: SqliteConnection) => T): T | undefined => {
    if (!database) return undefined;
    try {
      return work(database);
    } catch (error) {
      warn('[turn-recovery] could not access interrupted turns', error);
      return undefined;
    }
  };
  return {
    observe(event: JsonValue) {
      if (!isRecord(event) || typeof event.type !== 'string' || !isRecord(event.data)) return;
      const sessionId = event.data.sessionID;
      if (typeof sessionId !== 'string' || !isRecord(event.durable)) return;
      const sequence = event.durable.seq;
      if (event.durable.aggregateID !== sessionId || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) return;
      if ((startup.get(sessionId)?.sequence ?? -1) >= sequence) return;
      if (endsTurn({ type: event.type, data: event.data })) {
        startup.delete(sessionId);
        useDatabase((db) => db.run('DELETE FROM interrupted_turn WHERE sessionId = ? AND sequence < ?', [sessionId, sequence]));
        return sessionId;
      }
      const startedAt = event.created;
      if (event.type === 'session.execution.started' && typeof startedAt === 'number') {
        startup.delete(sessionId);
        useDatabase((db) => db.run(`INSERT INTO interrupted_turn (sessionId, startedAt, sequence)
          VALUES (?, ?, ?) ON CONFLICT(sessionId) DO UPDATE SET
          startedAt = excluded.startedAt, sequence = excluded.sequence, consumed = 0
          WHERE interrupted_turn.sequence < excluded.sequence`, [sessionId, startedAt, sequence]));
      } else if (event.type === 'session.inbox.enqueued' && isRecord(event.data.item) && event.data.item.type === 'user') {
        startup.delete(sessionId);
        useDatabase((db) => db.run('DELETE FROM interrupted_turn WHERE sessionId = ? AND sequence < ?', [sessionId, sequence]));
      }
    },
    candidates: () => [...startup.values()],
    isCandidate: (turn: InterruptedTurn) => startup.get(turn.sessionId) === turn,
    discard(turn: InterruptedTurn) {
      startup.delete(turn.sessionId);
      useDatabase((db) => db.run('DELETE FROM interrupted_turn WHERE sessionId = ? AND sequence = ?', [turn.sessionId, turn.sequence]));
    },
    consume(sessionId: string, turn?: InterruptedTurn) {
      startup.delete(sessionId);
      if (!database) return !turn;
      return useDatabase((db) => db.transaction(() => {
        if (!turn && !db.get('SELECT sessionId FROM interrupted_turn WHERE sessionId = ?', [sessionId])) return true;
        const sequence = turn ? ' AND sequence = ?' : '';
        return Boolean(db.get(`UPDATE interrupted_turn SET consumed = 1
          WHERE sessionId = ? AND consumed = 0${sequence} RETURNING sessionId`, turn ? [sessionId, turn.sequence] : [sessionId]));
      })) === true;
    },
    close() {
      database?.close();
      database = undefined;
    },
  };
}

export async function readInterruptedTurn(
  turn: InterruptedTurn,
  buildUrl: (route: string, prefix: string) => string,
  authHeaders: () => Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<'interrupted' | 'settled' | 'unknown'> {
  const route = `/api/session/${encodeURIComponent(turn.sessionId)}`;
  const response = await fetchImpl(buildUrl(route, ''), {
    headers: { Accept: 'application/json', ...authHeaders() },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return response.status === 404 ? 'settled' : 'unknown';
  }
  const parsed = sessionSchema.safeParse(unwrapOpenCodeResponse(await response.json()));
  if (!parsed.success || parsed.data.id !== turn.sessionId) return 'unknown';
  const { busy, idle, archived } = parsed.data.time;
  if (archived != null || (idle != null && idle >= turn.startedAt)) return 'settled';
  if (busy == null || busy < turn.startedAt) return 'unknown';
  return busy === turn.startedAt ? 'interrupted' : 'settled';
}
