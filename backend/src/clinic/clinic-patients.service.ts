import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise';
import type { Client, ClientChannel } from 'ssh2';
import type { EnvironmentVariables } from '../config/env.validation.js';
import { clinicLoginConfigured, openClinicSsh } from './clinic-ssh.js';

/** HNs per query (one `IN (...)` each). */
const HN_CHUNK = 2_000;
const MYSQL_CONNECT_TIMEOUT_MS = 8_000;
const QUERY_TIMEOUT_MS = 15_000;

export type PhoneLookup =
  | { status: 'ok'; phones: Map<string, string> }
  /** The SSH / MySQL settings are not filled in: phone numbers are simply not read. */
  | { status: 'not_configured' }
  /** The clinic server could not be reached or refused the login or the query. `reason` is for the log only. */
  | { status: 'failed'; reason: string };

/**
 * A phone number as it should appear in the file: the first number-like part of the text, with spaces, dashes, dots and
 * brackets removed and a leading "+" kept ("081-234-5678" -> "0812345678", "0812345678, 0898765432" -> "0812345678").
 * Fewer than 9 or more than 15 digits (placeholders such as "-" or "0", free text) give '': a blank cell, never a
 * made-up number. It is always written to the file as text, so the leading 0 survives.
 */
export function phoneOf(value: unknown): string {
  const raw = typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  const found = /\+?\d[\d\s().-]{6,}\d/.exec(raw);
  if (!found) return '';
  const cleaned = found[0].replace(/[\s().-]/g, '');
  const digits = cleaned.replace(/\D/g, '').length;
  return digits >= 9 && digits <= 15 ? cleaned : '';
}

/**
 * Reads patient phone numbers (`patient.Tel`) from a clinic server's DreaseV2 MySQL.
 *
 * That MySQL only lets its root account in from the server itself, so the connection goes the way Navicat's SSH tab does
 * it: SSH into the clinic server, open a channel to 127.0.0.1:3306 there, and log in to MySQL over that channel. Nothing
 * runs in a shell on the clinic server, and only `SELECT HN, Tel FROM patient WHERE HN IN (...)` is sent.
 * One SSH connection per lookup, closed at the end (exports are rare; nothing is kept open on the clinic servers).
 * See `openClinicSsh` for how the connection is made (and why the host key is not checked).
 */
@Injectable()
export class ClinicPatientsService {
  private readonly logger = new Logger(ClinicPatientsService.name);

  constructor(private readonly config: ConfigService<EnvironmentVariables, true>) {}

  get configured(): boolean {
    return clinicLoginConfigured(this.config);
  }

  /** Phone numbers by HN (exact HN, as stored). HNs without a usable number are not in the map. */
  async phonesByHn(ip: string, hns: string[]): Promise<PhoneLookup> {
    if (!this.configured) return { status: 'not_configured' };
    if (hns.length === 0) return { status: 'ok', phones: new Map() };

    let ssh: Client | undefined;
    let db: Connection | undefined;
    try {
      const connection = await openClinicSsh(this.config, ip);
      ssh = connection;
      const channel = await new Promise<ClientChannel>((resolve, reject) =>
        connection.forwardOut('127.0.0.1', 0, '127.0.0.1', 3306, (err, stream) => (err ? reject(err) : resolve(stream))),
      );
      db = await mysql.createConnection({
        stream: channel,
        user: this.config.get('CLINIC_MYSQL_USER', { infer: true }),
        password: this.config.get('CLINIC_MYSQL_PASSWORD', { infer: true }) ?? '',
        database: this.config.get('CLINIC_MYSQL_DB', { infer: true }),
        connectTimeout: MYSQL_CONNECT_TIMEOUT_MS,
        // Plain text back from MySQL; dates and big numbers are not read here.
        supportBigNumbers: true,
        dateStrings: true,
      });

      const phones = new Map<string, string>();
      for (let i = 0; i < hns.length; i += HN_CHUNK) {
        const [rows] = await db.query<RowDataPacket[]>(
          { sql: 'SELECT HN, Tel FROM patient WHERE HN IN (?)', timeout: QUERY_TIMEOUT_MS },
          [hns.slice(i, i + HN_CHUNK)],
        );
        for (const row of rows) {
          const hn = typeof row.HN === 'string' ? row.HN : row.HN == null ? '' : String(row.HN);
          if (hn === '' || phones.has(hn)) continue;
          const phone = phoneOf(row.Tel);
          if (phone) phones.set(hn, phone);
        }
      }
      return { status: 'ok', phones };
    } catch (err) {
      const reason = `${(err as { code?: string; level?: string }).code ?? (err as { level?: string }).level ?? (err as Error).name}: ${(err as Error).message}`
        // Never let an account name or host from a MySQL error reach the log as-is.
        .replace(/'[^']*'@'[^']*'/g, "'<user>'@'<host>'");
      this.logger.warn(`Phone lookup on clinic ${ip} failed: ${reason}`);
      return { status: 'failed', reason };
    } finally {
      await db?.end().catch(() => undefined);
      ssh?.end();
    }
  }
}
