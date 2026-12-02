import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise';
import type { Client, ClientChannel, SFTPWrapper } from 'ssh2';
import type { Readable } from 'node:stream';
import type { EnvironmentVariables } from '../config/env.validation.js';
import { clinicLoginConfigured, openClinicSsh } from './clinic-ssh.js';

const MYSQL_CONNECT_TIMEOUT_MS = 8_000;
const MYSQL_QUERY_TIMEOUT_MS = 15_000;

export interface RemoteFileInfo {
  size: number;
}

/**
 * One open SSH connection to a clinic server, with what the exports need over it: SFTP for the image files and a MySQL
 * connection (through a channel to 127.0.0.1:3306 on that server) for the clinic's catalogue tables. Close it when done.
 */
export class ClinicSession {
  private sftpWrapper: SFTPWrapper | undefined;
  private mysqlConnection: Connection | undefined;
  private closed = false;

  constructor(
    readonly ip: string,
    private readonly ssh: Client,
    private readonly config: ConfigService<EnvironmentVariables, true>,
  ) {
    // The connection can end by itself (network drop, server restart): anything waiting on it must fail, not hang.
    ssh.once('close', () => {
      this.closed = true;
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private sftp(): Promise<SFTPWrapper> {
    if (this.sftpWrapper) return Promise.resolve(this.sftpWrapper);
    return new Promise((resolve, reject) => {
      this.ssh.sftp((err, sftp) => {
        if (err) return reject(err);
        this.sftpWrapper = sftp;
        resolve(sftp);
      });
    });
  }

  /** Size of a regular file, or null when there is no such file (or it is not a regular file). */
  async stat(path: string): Promise<RemoteFileInfo | null> {
    const sftp = await this.sftp();
    return new Promise((resolve, reject) => {
      sftp.stat(path, (err, stats) => {
        if (err) {
          // SFTP status 2 = no such file. Anything else (permission, dropped connection) is a real failure.
          if ((err as { code?: number }).code === 2) return resolve(null);
          return reject(err);
        }
        resolve(stats.isFile() ? { size: stats.size } : null);
      });
    });
  }

  /** True when `path` is a directory. */
  async isDirectory(path: string): Promise<boolean> {
    const sftp = await this.sftp();
    return new Promise((resolve) => {
      sftp.stat(path, (err, stats) => resolve(!err && stats.isDirectory()));
    });
  }

  async readFile(path: string): Promise<Buffer> {
    const sftp = await this.sftp();
    return new Promise((resolve, reject) => {
      sftp.readFile(path, (err, data) => (err ? reject(err) : resolve(data)));
    });
  }

  /** Content of a big file as a stream (read in pieces, never held whole). */
  async readStream(path: string): Promise<Readable> {
    const sftp = await this.sftp();
    return sftp.createReadStream(path, { highWaterMark: 256 * 1024 });
  }

  /** Runs a read-only query on the clinic's MySQL. */
  async query<T extends RowDataPacket>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (!this.mysqlConnection) {
      const channel = await new Promise<ClientChannel>((resolve, reject) =>
        this.ssh.forwardOut('127.0.0.1', 0, '127.0.0.1', 3306, (err, stream) => (err ? reject(err) : resolve(stream))),
      );
      this.mysqlConnection = await mysql.createConnection({
        stream: channel,
        user: this.config.get('CLINIC_MYSQL_USER', { infer: true }),
        password: this.config.get('CLINIC_MYSQL_PASSWORD', { infer: true }) ?? '',
        database: this.config.get('CLINIC_MYSQL_DB', { infer: true }),
        connectTimeout: MYSQL_CONNECT_TIMEOUT_MS,
        dateStrings: true,
      });
    }
    const [rows] = await this.mysqlConnection.query<T[]>({ sql, timeout: MYSQL_QUERY_TIMEOUT_MS }, params);
    return rows;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.mysqlConnection?.end().catch(() => undefined);
    this.ssh.end();
  }
}

/**
 * Opens {@link ClinicSession}s: SSH into a clinic server with the shared clinic login (see `openClinicSsh`). The image
 * files and the MySQL catalogue are read over that one connection; nothing is installed or run in a shell there.
 */
@Injectable()
export class ClinicFilesService {
  private readonly logger = new Logger(ClinicFilesService.name);

  constructor(private readonly config: ConfigService<EnvironmentVariables, true>) {}

  get configured(): boolean {
    return clinicLoginConfigured(this.config);
  }

  /** Folder that holds `mris_images/` on every clinic server (the DreaseV2 web app's `public/nas-doctorease`). */
  get imageRoot(): string {
    return this.config.get('CLINIC_IMAGE_ROOT', { infer: true }).replace(/\/+$/, '');
  }

  /** Opens a session. Failures become a 503 the page can show; the technical reason goes to the log. */
  async open(ip: string, options: { keepAlive?: boolean } = {}): Promise<ClinicSession> {
    try {
      const ssh = await openClinicSsh(this.config, ip, options);
      return new ClinicSession(ip, ssh, this.config);
    } catch (err) {
      this.logger.warn(`SSH to clinic ${ip} failed: ${(err as { level?: string }).level ?? ''} ${(err as Error).message}`);
      throw new ServiceUnavailableException({
        success: false,
        message: `เชื่อมต่อเครื่องสาขา ${ip} ทาง SSH ไม่ได้ (เครื่องปิดอยู่ VPN ไม่ทำงาน หรือรหัสผ่านเครื่องไม่ตรง)`,
      });
    }
  }
}
