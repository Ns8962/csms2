import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import type { Document } from 'mongodb';
import type { RowDataPacket } from 'mysql2/promise';
import { AuditService } from '../audit/audit.service.js';
import { ClinicConnectionService } from '../clinic/clinic-connection.service.js';
import { ClinicFilesService, type ClinicSession } from '../clinic/clinic-files.service.js';
import { COLLECTIONS } from '../clinic/drease-v2.types.js';
import type { Actor } from '../common/auth/auth-user.js';
import type { OpdImagesDto } from './export.dto.js';
import { parseHnList } from './export-support.js';
import {
  buildFolderMap,
  type DoctypeRow,
  humanBytes,
  isDay,
  MAX_OPD_HN,
  type OpdPage,
  placePages,
  remotePathOf,
  thaiDay,
} from './opd-image-support.js';
import { ZipWriter } from './zip-writer.js';

/** What a request asks for, after checking. */
export interface OpdFilter {
  ip: string;
  /** Empty = every patient of the clinic. */
  hns: string[];
  from?: string;
  to?: string;
  /** Asked for part `part` (1-based) of an export cut into `split` ZIP files. */
  split?: number;
  part?: number;
  /** The patients of that part, by `_id`: after `after` (exclusive) up to `last` (inclusive). Set when the download starts. */
  slice?: { after?: unknown; last: unknown };
}

/** One ZIP file of a split export: a run of patients (in `_id` order) and what it holds. */
export interface OpdPart {
  patients: number;
  pages: number;
}

export interface OpdPlan {
  /** In how many ZIP files the export is cut: 1 unless it is bigger than SPLIT_ABOVE_BYTES. */
  split: number;
  /** The files when `split` > 1, in download order (a patient is never cut in two). Empty otherwise. */
  parts: OpdPart[];
  patients: number;
  pages: number;
  /** Estimated size of the archive in bytes; null when no file could be measured. */
  estimatedBytes: number | null;
  /** True when every page was measured (a small request), false when the size is extrapolated from a sample. */
  exact: boolean;
  sampled: number;
  /** Of the sampled pages, how many have no file on the clinic server. */
  sampledMissing: number;
  /** Another image export is running: a new one would be refused. */
  busy: boolean;
}

interface Ticket {
  filter: OpdFilter;
  username: string;
  requestIp: string;
  expiresAt: number;
}

/** Page of one HN document as the pipeline hands it over. */
interface PageRow {
  doctype?: unknown;
  vd?: unknown;
  page?: unknown;
  url?: unknown;
  at?: unknown;
}

/** One file to put in the archive, with what was loaded of it ahead of time. */
interface Job {
  zipPath: string;
  remote: string;
  mtime: Date;
  code: string;
}
type Loaded =
  | { kind: 'buffer'; data: Buffer }
  | { kind: 'big'; size: number }
  | { kind: 'missing'; reason: string };

const TICKET_TTL_MS = 120_000;
/** HN documents read from the clinic per round trip (each holds all pages of an HN, up to ~500). */
const HN_BATCH = 20;
/** Files read ahead of the one being written, so the long-distance link stays busy. */
const LOOKAHEAD = 8;
/** Files up to this size are read whole into memory ahead of time; bigger ones are streamed when their turn comes. */
const MEMORY_FILE_MAX = 4 * 1024 * 1024;
const SAMPLE_PAGES = 300;
const SAMPLE_HNS = 40;
const SAMPLE_CONCURRENCY = 16;
const MAX_MISSING_LISTED = 500;
const PLAN_QUERY_MS = 120_000;
/** Exports sending at once. Each holds a few MB of read-ahead files and one SSH session to the clinic; the service has a 350 MB limit. */
const MAX_PARALLEL = 16;
/** How long the cut of an export into parts is remembered, so every part of one export is cut the same way and the clinic is asked once. */
const SPLIT_CACHE_MS = 12 * 3_600_000;
const SPLIT_CACHE_MAX = 20;
const GB = 1024 ** 3;
/** An export estimated above this is cut into several ZIP files. */
const SPLIT_ABOVE_BYTES = 20 * GB;
/** Size aimed at per ZIP file. Below the 5 GB the user wants because the cut is by page count, so a file can come out a little bigger. */
const PART_TARGET_BYTES = 4.5 * GB;

/** `$filter` condition: the pages worth exporting (not trashed, with a file path, inside the date range). */
function wantedPage(from?: string, to?: string): Document {
  const url: Document = { $arrayElemAt: ['$$p.rev.url', -1] };
  const conditions: Document[] = [
    {
      $ne: [
        { $toLower: { $cond: [{ $eq: [{ $type: '$$p.doctype' }, 'string'] }, '$$p.doctype', ''] } },
        'trash',
      ],
    },
    { $cond: [{ $eq: [{ $type: url }, 'string'] }, { $gt: [{ $strLenCP: url }, 0] }, false] },
  ];
  if (from || to) {
    const range: Document[] = [];
    if (from) range.push({ $gte: ['$$p.vd_first', from] });
    if (to) range.push({ $lte: ['$$p.vd_first', to] });
    conditions.push({ $cond: [{ $eq: [{ $type: '$$p.vd_first' }, 'string'] }, { $and: range }, false] });
  }
  return { $and: conditions };
}

const pagesOf = (from?: string, to?: string): Document => ({
  $filter: { input: { $cond: [{ $isArray: '$page' }, '$page', []] }, as: 'p', cond: wantedPage(from, to) },
});

/** The same pages cut down to what the export needs (the last revision's file and date only). */
const slimPagesOf = (from?: string, to?: string): Document => ({
  $map: {
    input: pagesOf(from, to),
    as: 'p',
    in: {
      doctype: '$$p.doctype',
      vd: '$$p.vd_first',
      page: '$$p.page',
      url: { $arrayElemAt: ['$$p.rev.url', -1] },
      at: { $arrayElemAt: ['$$p.rev.created_at', -1] },
    },
  },
});

const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

/** At most `limit` tasks at once; results in the order of `items`. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

/** Plain page the browser can show inside the hidden download frame when the download cannot start. */
function messagePage(res: Response, status: number, message: string): void {
  const safe = message.replace(/[<>&]/g, (c) => (c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&amp;'));
  res
    .status(status)
    .set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    .send(`<!doctype html><html lang="th"><meta charset="utf-8"><title>Export รูป OPD</title><body style="font-family:sans-serif;padding:2rem">${safe}</body></html>`);
}

/**
 * Export รูป OPD: the OPD images of a clinic as one ZIP, `<HN>/<doctype>/<date>_<page>.jpg`.
 *
 * The index is the clinic's MongoDB `page` collection, the files are read from the clinic server over SFTP, and the ZIP
 * is built while it is sent: nothing is written to disk here and memory stays flat whatever the size (the clinic with the
 * most images has 534 GB). A request goes in three steps so the page can show problems in the app instead of in a broken
 * download: `plan` counts and estimates, `createTicket` checks and hands out a one-time link, `download` streams.
 */
@Injectable()
export class OpdImagesService {
  private readonly logger = new Logger(OpdImagesService.name);
  private readonly tickets = new Map<string, Ticket>();
  /** The exports sending right now, by what they ask for (see `keyOf`): at most MAX_PARALLEL, and the same one never twice. */
  private readonly active = new Set<string>();
  private readonly splitCache = new Map<string, { at: number; parts: Array<OpdPart & { after?: unknown; last?: unknown }> }>();

  constructor(
    private readonly clinic: ClinicConnectionService,
    private readonly files: ClinicFilesService,
    private readonly audit: AuditService,
  ) {
    const sweeper = setInterval(() => {
      const now = Date.now();
      for (const [id, t] of this.tickets) if (t.expiresAt <= now) this.tickets.delete(id);
    }, 30_000);
    sweeper.unref();
  }

  // ------------------------------------------------------------------ checking the request

  parse(dto: OpdImagesDto): OpdFilter {
    const hns = parseHnList(dto.hn, MAX_OPD_HN);
    if (typeof hns === 'string') throw new BadRequestException({ success: false, message: hns });
    for (const [value, label] of [[dto.date_from, 'เริ่มต้น'], [dto.date_to, 'สิ้นสุด']] as const) {
      if (value !== undefined && !isDay(value)) {
        throw new BadRequestException({ success: false, message: `วันที่${label}ไม่ถูกต้อง` });
      }
    }
    if (dto.date_from && dto.date_to && dto.date_from > dto.date_to) {
      throw new BadRequestException({ success: false, message: 'วันที่เริ่มต้นต้องไม่หลังวันที่สิ้นสุด' });
    }
    if (!this.files.configured) {
      throw new HttpException(
        { success: false, message: 'ยังไม่ได้ตั้งค่าการเชื่อมต่อเครื่องสาขา (SSH) จึงส่งออกรูปไม่ได้' },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    if ((dto.split === undefined) !== (dto.part === undefined) || (dto.part ?? 0) > (dto.split ?? 0)) {
      throw new BadRequestException({ success: false, message: 'ส่วนที่ขอไม่ถูกต้อง' });
    }
    return { ip: dto.ip, hns, from: dto.date_from, to: dto.date_to, split: dto.split, part: dto.part };
  }

  /**
   * Cuts the export into at most `count` runs of patients with about the same number of pages. Patients go in `_id` order,
   * the order the download reads them, and a patient is never split, so a part can be bigger than the average when one
   * patient has very many pages. The plan and every download of a part compute this the same way.
   */
  private async splitParts(filter: OpdFilter, count: number): Promise<Array<OpdPart & { after?: unknown; last?: unknown }>> {
    const cacheKey = JSON.stringify([filter.ip, filter.hns, filter.from ?? '', filter.to ?? '', count]);
    const cached = this.splitCache.get(cacheKey);
    if (cached && Date.now() - cached.at < SPLIT_CACHE_MS) return cached.parts;
    const parts = await this.computeParts(filter, count);
    this.splitCache.set(cacheKey, { at: Date.now(), parts });
    while (this.splitCache.size > SPLIT_CACHE_MAX) this.splitCache.delete(this.splitCache.keys().next().value as string);
    return parts;
  }

  private async computeParts(filter: OpdFilter, count: number): Promise<Array<OpdPart & { after?: unknown; last?: unknown }>> {
    const rows = await this.clinic.run(filter.ip, (db) =>
      db
        .collection(COLLECTIONS.pages)
        .aggregate(
          [
            { $match: this.hnMatch(filter) },
            { $project: { n: { $size: pagesOf(filter.from, filter.to) } } },
            { $match: { n: { $gt: 0 } } },
            { $sort: { _id: 1 } },
          ],
          { maxTimeMS: PLAN_QUERY_MS },
        )
        .toArray(),
    );
    const total = rows.reduce((a, r) => a + Number(r.n), 0);
    const target = Math.ceil(total / count);
    const parts: Array<OpdPart & { after?: unknown; last: unknown }> = [];
    let current: (OpdPart & { after?: unknown; last: unknown }) | null = null;
    let previousLast: unknown;
    for (const r of rows) {
      current ??= { patients: 0, pages: 0, after: previousLast, last: r._id };
      current.patients++;
      current.pages += Number(r.n);
      current.last = r._id;
      if (current.pages >= target && parts.length < count - 1) {
        parts.push(current);
        previousLast = current.last;
        current = null;
      }
    }
    if (current) parts.push(current);
    // The last part has no upper bound, so patients added to the clinic after the plan still land in some part.
    const final = parts.at(-1);
    if (final) final.last = undefined;
    return parts;
  }

  private hnMatch(filter: OpdFilter): Document {
    return filter.hns.length > 0 ? { hn: { $in: filter.hns } } : {};
  }

  // ------------------------------------------------------------------ step 1: plan

  async plan(dto: OpdImagesDto): Promise<OpdPlan> {
    const filter = this.parse(dto);
    const counts = await this.clinic.run(filter.ip, async (db) => {
      const [row] = await db
        .collection(COLLECTIONS.pages)
        .aggregate(
          [
            { $match: this.hnMatch(filter) },
            { $project: { n: { $size: pagesOf(filter.from, filter.to) } } },
            {
              $group: {
                _id: null,
                patients: { $sum: { $cond: [{ $gt: ['$n', 0] }, 1, 0] } },
                pages: { $sum: '$n' },
              },
            },
          ],
          { maxTimeMS: PLAN_QUERY_MS },
        )
        .toArray();
      return { patients: Number(row?.patients ?? 0), pages: Number(row?.pages ?? 0) };
    });
    const base = { split: 1, parts: [] as OpdPart[], ...counts, estimatedBytes: null, exact: false, sampled: 0, sampledMissing: 0, busy: this.active.size >= MAX_PARALLEL };
    if (counts.pages === 0) return base;

    // Size: measure every file of a small request, otherwise a random sample of pages and scale up.
    const rows = await this.clinic.run(filter.ip, async (db) => {
      const col = db.collection(COLLECTIONS.pages);
      const small = counts.pages <= SAMPLE_PAGES;
      const docs = await col
        .aggregate(
          [
            { $match: this.hnMatch(filter) },
            // Sample only patients that have pages in the request: with a date range most random patients have none.
            ...(small
              ? []
              : [
                  { $match: { $expr: { $gt: [{ $size: pagesOf(filter.from, filter.to) }, 0] } } },
                  { $sample: { size: SAMPLE_HNS } },
                ]),
            { $project: { pages: slimPagesOf(filter.from, filter.to) } },
          ],
          { maxTimeMS: PLAN_QUERY_MS },
        )
        .toArray();
      const urls = docs.flatMap((d) => ((d.pages as PageRow[]) ?? []).map((p) => text(p.url)));
      if (!small) {
        for (let i = urls.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [urls[i], urls[j]] = [urls[j] as string, urls[i] as string];
        }
      }
      return { urls: urls.slice(0, SAMPLE_PAGES), exact: small };
    });

    const session = await this.files.open(filter.ip);
    try {
      const root = this.files.imageRoot;
      if (!(await session.isDirectory(`${root}/mris_images/page`))) {
        throw new NotFoundException({ success: false, message: 'ไม่พบโฟลเดอร์รูป OPD บนเครื่องสาขานี้' });
      }
      const sizes = await mapLimit(rows.urls, SAMPLE_CONCURRENCY, async (url) => {
        const remote = remotePathOf(root, url);
        if (!remote) return null;
        return (await session.stat(remote).catch(() => null))?.size ?? null;
      });
      const found = sizes.filter((s): s is number => s !== null);
      const total = found.reduce((a, b) => a + b, 0);
      const estimatedBytes =
        found.length === 0 ? null : rows.exact ? total : Math.round((total / found.length) * counts.pages);
      const result = { ...base, estimatedBytes, exact: rows.exact, sampled: sizes.length, sampledMissing: sizes.length - found.length };
      if (estimatedBytes !== null && estimatedBytes > SPLIT_ABOVE_BYTES) {
        const wanted = Math.min(400, Math.ceil(estimatedBytes / PART_TARGET_BYTES));
        const parts = await this.splitParts(filter, wanted);
        // `split` is the number the download must be asked with (the cut depends on it), not parts.length, which can be smaller.
        if (parts.length > 1) return { ...result, split: wanted, parts: parts.map(({ patients, pages }) => ({ patients, pages })) };
      }
      return result;
    } finally {
      await session.close();
    }
  }

  // ------------------------------------------------------------------ step 2: ticket

  createTicket(dto: OpdImagesDto, actor: Actor): { ticket: string; expiresInSeconds: number } {
    const filter = this.parse(dto);
    if (this.active.size >= MAX_PARALLEL) throw this.busy();
    if (this.active.has(this.keyOf(filter))) throw this.busy(true);
    const ticket = randomBytes(24).toString('base64url');
    this.tickets.set(ticket, {
      filter,
      username: actor.user.username,
      requestIp: actor.requestIp,
      expiresAt: Date.now() + TICKET_TTL_MS,
    });
    return { ticket, expiresInSeconds: TICKET_TTL_MS / 1000 };
  }

  private keyOf(filter: OpdFilter): string {
    return JSON.stringify([filter.ip, filter.hns, filter.from ?? '', filter.to ?? '', filter.split ?? 0, filter.part ?? 0]);
  }

  private busy(same = false): HttpException {
    return new HttpException(
      {
        success: false,
        message: same
          ? 'ส่วนนี้กำลังดาวน์โหลดอยู่แล้ว'
          : `ระบบกำลังสร้างไฟล์รูป OPD ครบ ${MAX_PARALLEL} งานพร้อมกันแล้ว กรุณารอให้งานใดงานหนึ่งเสร็จแล้วลองใหม่`,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  // ------------------------------------------------------------------ step 3: download

  async download(ticketId: string, res: Response): Promise<void> {
    const ticket = this.tickets.get(ticketId);
    this.tickets.delete(ticketId); // one use only
    if (!ticket || ticket.expiresAt <= Date.now()) {
      return messagePage(res, 410, 'ลิงก์ดาวน์โหลดหมดอายุหรือถูกใช้ไปแล้ว กรุณากดดาวน์โหลดจากหน้า Export รูป OPD ใหม่');
    }
    const key = this.keyOf(ticket.filter);
    if (this.active.size >= MAX_PARALLEL || this.active.has(key)) {
      return messagePage(res, 429, this.busy(this.active.has(key)).message);
    }

    this.active.add(key);
    const startedAt = Date.now();
    const stats = { patients: 0, files: 0, bytes: 0, missing: 0, aborted: false, failed: false };
    let session: ClinicSession | undefined;
    let headersSent = false;
    try {
      session = await this.files.open(ticket.filter.ip, { keepAlive: true });
      let filter = ticket.filter;
      const root = this.files.imageRoot;
      if (!(await session.isDirectory(`${root}/mris_images/page`))) {
        return messagePage(res, 404, 'ไม่พบโฟลเดอร์รูป OPD บนเครื่องสาขานี้');
      }
      const folders = await this.loadFolders(session);
      if (filter.split !== undefined && filter.part !== undefined) {
        const part = (await this.splitParts(filter, filter.split))[filter.part - 1];
        if (!part) return messagePage(res, 404, 'ไม่พบรูปในส่วนที่ขอ ข้อมูลอาจเปลี่ยนไป กรุณากด "ตรวจสอบจำนวนรูป" ใหม่');
        filter = { ...filter, slice: { after: part.after, last: part.last } };
      }

      let clientGone = false;
      res.on('close', () => {
        if (!res.writableEnded) clientGone = true;
      });
      const sink = (chunk: Buffer): Promise<void> =>
        new Promise((resolve, reject) => {
          if (clientGone || res.destroyed) return reject(new Error('client went away'));
          if (res.write(chunk)) return resolve();
          const onDrain = () => {
            cleanup();
            resolve();
          };
          const onClose = () => {
            cleanup();
            reject(new Error('client went away'));
          };
          const cleanup = () => {
            res.off('drain', onDrain);
            res.off('close', onClose);
          };
          res.once('drain', onDrain);
          res.once('close', onClose);
        });

      // The first file decides whether there is anything to send, before any byte of the archive goes out.
      const jobs = this.jobs(filter, folders, root, stats);
      const first = await jobs.next();
      if (first.done) {
        return messagePage(res, 404, 'ไม่พบรูป OPD ตามเงื่อนไขที่เลือก');
      }

      res.status(200).set({
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${this.fileName(filter)}"`,
        'Cache-Control': 'no-store',
        // Tells nginx to pass the bytes on as they come instead of collecting them.
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
      headersSent = true;

      const zip = new ZipWriter(sink);
      const missing: string[] = [];
      const folderUse = new Map<string, number>();
      const seen = (async function* () {
        yield first.value;
        for (;;) {
          const n = await jobs.next();
          if (n.done) return;
          yield n.value;
        }
      })();

      for await (const [job, loaded] of this.inOrder(seen, session)) {
        if (clientGone) throw new Error('client went away');
        if (loaded.kind === 'missing') {
          stats.missing++;
          if (missing.length < MAX_MISSING_LISTED) missing.push(`${job.zipPath}  (${loaded.reason})`);
          continue;
        }
        let size = 0;
        if (loaded.kind === 'buffer') {
          await zip.addBuffer(job.zipPath, loaded.data, job.mtime);
          size = loaded.data.length;
        } else {
          const before = zip.bytesWritten;
          await zip.addStream(job.zipPath, job.mtime, await session.readStream(job.remote));
          size = zip.bytesWritten - before;
        }
        stats.files++;
        stats.bytes += size;
        const folder = job.zipPath.split('/')[1] as string;
        folderUse.set(folder, (folderUse.get(folder) ?? 0) + 1);
      }

      const summary = this.summary(filter, stats, missing, folders, folderUse, startedAt);
      await zip.addBuffer('_summary.txt', Buffer.from(summary, 'utf8'), new Date());
      await zip.finish();
      res.end();
    } catch (err) {
      const clientLeft = (err as Error).message === 'client went away';
      stats.aborted = clientLeft;
      stats.failed = !clientLeft;
      if (!clientLeft) this.logger.error(`OPD image export of ${ticket.filter.ip} failed: ${(err as Error).message}`);
      if (headersSent) {
        // The archive is incomplete. Cut the connection so the browser reports a failed download: ending it cleanly
        // would hand over a file that looks finished but has no central directory.
        res.destroy();
      } else if (!res.headersSent) {
        const http = err instanceof HttpException ? err : null;
        messagePage(res, http?.getStatus() ?? 500, ((http?.getResponse() as { message?: string } | undefined)?.message) ?? 'ส่งออกรูป OPD ไม่สำเร็จ กรุณาลองใหม่');
      }
    } finally {
      this.active.delete(key);
      await session?.close();
      // An export that never started sending (nothing to send, folder missing, no connection) is not worth an audit row.
      if (headersSent) await this.record(ticket, stats, startedAt);
    }
  }

  // ------------------------------------------------------------------ pieces of the download

  private fileName(filter: OpdFilter): string {
    const hn =
      filter.hns.length === 0 ? '' : filter.hns.length === 1 ? `_HN-${(filter.hns[0] as string).replace(/[^\w.-]/g, '_').slice(0, 30)}` : `_HN-${filter.hns.length}patients`;
    const dates = filter.from || filter.to ? `_${filter.from ?? 'start'}_to_${filter.to ?? 'end'}` : '';
    const pad = (n: number) => String(n).padStart(String(filter.split ?? 1).length, '0');
    const part = filter.part !== undefined && filter.split !== undefined ? `_part-${pad(filter.part)}-of-${filter.split}` : '';
    return `OPD-images_${filter.ip.replace(/[^\w.-]/g, '_')}${hn}${dates}_${thaiDay(new Date())}${part}.zip`;
  }

  /** Doctype code -> folder from the clinic's MySQL; without it every folder is named by its code. */
  private async loadFolders(session: ClinicSession): Promise<Map<string, string>> {
    try {
      const rows = await session.query<RowDataPacket & { PDCode: string; doctype_name: string }>(
        'SELECT PDCode, doctype_name FROM doctype ORDER BY id',
      );
      return buildFolderMap(rows.map((r): DoctypeRow => ({ code: text(r.PDCode), name: text(r.doctype_name) })));
    } catch (err) {
      this.logger.warn(`Doctype names of clinic ${session.ip} not read (${(err as Error).message}); folders are named by code`);
      return new Map();
    }
  }

  /** Every file to export, HN by HN, read from the clinic in pages by `_id` (no cursor is held open for hours). */
  private async *jobs(
    filter: OpdFilter,
    folders: Map<string, string>,
    root: string,
    stats: { patients: number; missing: number },
  ): AsyncGenerator<Job> {
    let after: unknown = filter.slice?.after;
    const last = filter.slice?.last;
    for (;;) {
      const batch = await this.clinic.run(filter.ip, (db) =>
        db
          .collection(COLLECTIONS.pages)
          .aggregate(
            [
              {
                $match: {
                  ...this.hnMatch(filter),
                  ...(after === undefined && last === undefined
                    ? {}
                    : { _id: { ...(after === undefined ? {} : { $gt: after }), ...(last === undefined ? {} : { $lte: last }) } }),
                },
              },
              { $sort: { _id: 1 } },
              { $limit: HN_BATCH },
              { $project: { hn: 1, pages: slimPagesOf(filter.from, filter.to) } },
            ],
            { maxTimeMS: PLAN_QUERY_MS },
          )
          .toArray(),
      );
      if (batch.length === 0) return;
      for (const doc of batch) {
        after = doc._id;
        const hn = text(doc.hn).trim();
        const pages: OpdPage[] = ((doc.pages as PageRow[]) ?? []).map((p) => ({
          doctype: text(p.doctype),
          visit: text(p.vd),
          page: text(p.page),
          url: text(p.url),
          savedAt: p.at instanceof Date ? p.at : null,
        }));
        if (hn === '' || pages.length === 0) continue;
        stats.patients++;
        for (const placed of placePages(hn, pages, folders)) {
          const remote = remotePathOf(root, placed.page.url);
          // A stored path that is not safe is reported like a missing file; it is never opened.
          yield {
            zipPath: placed.zipPath,
            remote: remote ?? '',
            mtime: placed.page.savedAt ?? new Date(),
            code: placed.page.doctype,
          };
        }
      }
      if (batch.length < HN_BATCH) return;
    }
  }

  /** Loads files a few ahead of the one being written and hands them over in order. */
  private async *inOrder(source: AsyncGenerator<Job>, session: ClinicSession): AsyncGenerator<[Job, Loaded]> {
    const queue: Array<{ job: Job; loaded: Promise<Loaded> }> = [];
    let ended = false;
    const fill = async () => {
      while (!ended && queue.length < LOOKAHEAD) {
        const next = await source.next();
        if (next.done) {
          ended = true;
          return;
        }
        const loaded = this.load(session, next.value);
        loaded.catch(() => undefined); // its result is read in turn below; do not report it as unhandled meanwhile
        queue.push({ job: next.value, loaded });
      }
    };
    await fill();
    while (queue.length > 0) {
      const head = queue.shift() as { job: Job; loaded: Promise<Loaded> };
      const loaded = await head.loaded;
      await fill();
      yield [head.job, loaded];
    }
  }

  private async load(session: ClinicSession, job: Job): Promise<Loaded> {
    if (job.remote === '') return { kind: 'missing', reason: 'path not accepted' };
    try {
      const info = await session.stat(job.remote);
      if (!info) return { kind: 'missing', reason: 'not on the clinic server' };
      if (info.size > 0xfffffffe) return { kind: 'missing', reason: 'file larger than 4 GB' };
      if (info.size > MEMORY_FILE_MAX) return { kind: 'big', size: info.size };
      return { kind: 'buffer', data: await session.readFile(job.remote) };
    } catch (err) {
      if (session.isClosed) throw err; // the connection is gone: stop, do not label every remaining file missing
      return { kind: 'missing', reason: `read failed: ${(err as { code?: string }).code ?? (err as Error).message}`.slice(0, 120) };
    }
  }

  private summary(
    filter: OpdFilter,
    stats: { patients: number; files: number; bytes: number; missing: number },
    missing: string[],
    folders: Map<string, string>,
    folderUse: Map<string, number>,
    startedAt: number,
  ): string {
    const lines: string[] = [];
    lines.push('Export รูป OPD (CSMS 2)');
    lines.push(`สร้างเมื่อ: ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC`);
    lines.push(`เครื่องสาขา: ${filter.ip}`);
    lines.push(`ผู้ป่วย: ${filter.hns.length === 0 ? 'ทุกคน' : `${filter.hns.length} HN ที่ระบุ`}`);
    lines.push(`ช่วงวันที่เอกสาร: ${filter.from || filter.to ? `${filter.from ?? 'ต้น'} ถึง ${filter.to ?? 'ล่าสุด'}` : 'ทั้งหมด'}`);
    if (filter.part !== undefined && filter.split !== undefined) {
      lines.push(`ไฟล์นี้เป็นส่วนที่ ${filter.part} จาก ${filter.split} (แบ่งตามผู้ป่วย ผู้ป่วยหนึ่งคนอยู่ในส่วนเดียวเท่านั้น)`);
    }
    lines.push('ใช้รูปฉบับล่าสุดของแต่ละหน้า เหมือนหน้าระบบ DreaseV2 และไม่รวมหน้าที่อยู่ในถังขยะ (trash)');
    lines.push('');
    lines.push(`ผู้ป่วยที่มีรูป: ${stats.patients}`);
    lines.push(`รูปในไฟล์นี้: ${stats.files} (${humanBytes(stats.bytes)})`);
    lines.push(`รูปที่อ่านไม่ได้ ไม่อยู่ในไฟล์: ${stats.missing}`);
    lines.push(`ใช้เวลา: ${Math.round((Date.now() - startedAt) / 1000)} วินาที`);
    lines.push('');
    lines.push('ชื่อโฟลเดอร์ doctype: ใช้ชื่อภาษาอังกฤษตามระบบ ถ้าชื่อมีภาษาไทยใช้รหัส doctype แทน และ doctype ที่ชื่อซ้ำกันรวมอยู่โฟลเดอร์เดียว');
    const byFolder = new Map<string, string[]>();
    for (const [code, folder] of folders) {
      if (!folderUse.has(folder)) continue;
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), code]);
    }
    for (const [folder, count] of [...folderUse].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`  ${folder}  (${count} รูป; รหัส: ${(byFolder.get(folder) ?? ['-']).join(', ')})`);
    }
    if (missing.length > 0) {
      lines.push('');
      lines.push(`รูปที่อ่านไม่ได้ (แสดงไม่เกิน ${MAX_MISSING_LISTED} รายการ):`);
      for (const m of missing) lines.push(`  ${m}`);
    }
    return `${lines.join('\r\n')}\r\n`;
  }

  private async record(
    ticket: Ticket,
    stats: { patients: number; files: number; bytes: number; missing: number; aborted: boolean; failed: boolean },
    startedAt: number,
  ): Promise<void> {
    const { filter } = ticket;
    await this.audit.record({
      action: 'export.opd_images',
      username: ticket.username,
      clinicIp: filter.ip,
      clinicDb: this.clinic.dbName,
      collectionName: COLLECTIONS.pages,
      documentId: `${filter.hns.length === 0 ? 'ทุกคน' : `${filter.hns.length} HN`} ${filter.from ?? ''}..${filter.to ?? ''}`.trim(),
      before: null,
      after: {
        hn_filter_count: filter.hns.length,
        date_from: filter.from ?? null,
        date_to: filter.to ?? null,
        part: filter.part ?? null,
        split: filter.split ?? null,
        patients: stats.patients,
        files: stats.files,
        bytes: stats.bytes,
        missing: stats.missing,
        completed: !stats.aborted && !stats.failed,
        aborted_by_client: stats.aborted,
        failed: stats.failed,
        seconds: Math.round((Date.now() - startedAt) / 1000),
      },
      requestIp: ticket.requestIp,
    });
  }
}
