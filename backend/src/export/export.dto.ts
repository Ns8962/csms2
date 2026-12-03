import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { ClinicIpDto } from '../clinic/clinic-ip.dto.js';
import { trim } from '../common/validation.js';
import { MAX_COURSE_NAME_LENGTH, MAX_COURSE_NAMES } from './export-support.js';

const DATE_INVALID = 'วันที่ไม่ถูกต้อง';
const BRANCH_INVALID = 'สาขาไม่ถูกต้อง กรุณาเลือกสาขาใหม่';
const HN_INVALID = 'HN ไม่ถูกต้อง กรุณาตรวจสอบ';
const SCOPE_INVALID = 'ตัวเลือกสถานะคอร์สไม่ถูกต้อง';
const COURSE_NAMES_INVALID = 'รายการคอร์สที่เลือกไม่ถูกต้อง กรุณาเลือกใหม่';

export const COURSE_SCOPES = ['active', 'active_expired', 'all'] as const;
export type CourseScope = (typeof COURSE_SCOPES)[number];

/**
 * POST /export/df: doctor-fee rows created between two calendar days, both included,
 * counted in Thai time (UTC+7). Dates are `yyyy-mm-dd`, the value of an <input type="date">.
 * Whether they are real dates and in order is checked by ExportService (it needs the same parser).
 */
export class ExportDfDto extends ClinicIpDto {
  @Transform(trim)
  @IsString({ message: 'กรุณาเลือกวันที่เริ่มต้น' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_INVALID })
  from!: string;

  @Transform(trim)
  @IsString({ message: 'กรุณาเลือกวันที่สิ้นสุด' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_INVALID })
  to!: string;
}

/** An empty string means "not given" (the UI sends '' for "all branches" / no expiry limit). */
const emptyToUndefined = ({ value }: { value: unknown }): unknown => {
  const v = typeof value === 'string' ? value.trim() : value;
  return v === '' ? undefined : v;
};

/**
 * POST /export/branches: the branches that appear on the bills of one clinic server.
 */
export class ExportBranchesDto extends ClinicIpDto {}

/**
 * One branch exactly as POST /export/branches lists it. Both parts are compared as stored: nothing is
 * trimmed (a name stored with a trailing space must still match), and an empty name means "bills that
 * have no branch name".
 */
export class ExportBranchDto {
  @IsString({ message: BRANCH_INVALID })
  @MaxLength(50, { message: BRANCH_INVALID })
  code!: string;

  @IsString({ message: BRANCH_INVALID })
  @MaxLength(200, { message: BRANCH_INVALID })
  name!: string;
}

/**
 * POST /export/courses: purchased courses that are still active, one row per treatment in the course.
 * `branch` picks one branch by code AND name (live data reuses the code "01" for different branches);
 * leave it out for every branch. `due_from` / `due_to` (yyyy-mm-dd, both included) limit the course
 * expiry date; leave them out for no limit.
 */
export class ExportCoursesDto extends ClinicIpDto {
  @IsOptional()
  @IsObject({ message: BRANCH_INVALID })
  @ValidateNested()
  @Type(() => ExportBranchDto)
  branch?: ExportBranchDto | null;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString({ message: DATE_INVALID })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_INVALID })
  due_from?: string;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString({ message: DATE_INVALID })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_INVALID })
  due_to?: string;

  /** One or more HNs (separated by space, comma or new line) to export only those patients; leave out for everyone. */
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString({ message: HN_INVALID })
  @MaxLength(4000, { message: HN_INVALID })
  hn?: string;

  /**
   * Which courses: `active` (default, still in use), `active_expired` (in use plus expired), `all` (every status,
   * which also brings in cancelled courses). With anything but `active` the file gets a "สถานะคอร์ส" column.
   */
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsIn(COURSE_SCOPES, { message: SCOPE_INVALID })
  course_scope?: CourseScope;

  /**
   * Only these courses, by name as POST /export/course-names lists them (compared after trimming spaces at both
   * ends, case and the rest exactly as stored). Leave out or send [] for every course.
   */
  @IsOptional()
  @IsArray({ message: COURSE_NAMES_INVALID })
  @ArrayMaxSize(MAX_COURSE_NAMES, { message: `เลือกคอร์สได้ไม่เกิน ${MAX_COURSE_NAMES} รายการต่อครั้ง` })
  @IsString({ each: true, message: COURSE_NAMES_INVALID })
  @MaxLength(MAX_COURSE_NAME_LENGTH, { each: true, message: COURSE_NAMES_INVALID })
  course_names?: string[];
}

/** POST /export/course-names: the course names the picker offers for one clinic and one status choice. */
export class ExportCourseNamesDto extends ClinicIpDto {
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsIn(COURSE_SCOPES, { message: SCOPE_INVALID })
  course_scope?: CourseScope;
}

/**
 * Which OPD images to export (plan, ticket and download all use the same choice). `hn` is one or more HNs separated by
 * space, comma, semicolon or new line; left out it means every patient of the clinic. `date_from` / `date_to`
 * (yyyy-mm-dd, both included) limit the visit date of the pages; either may be left out.
 */
export class OpdImagesDto extends ClinicIpDto {
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString({ message: HN_INVALID })
  @MaxLength(12_000, { message: HN_INVALID })
  hn?: string;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString({ message: DATE_INVALID })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_INVALID })
  date_from?: string;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString({ message: DATE_INVALID })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: DATE_INVALID })
  date_to?: string;

  /** Ticket only: the export is cut into this many ZIP parts (the plan said how many) and `part` (1-based) is the one wanted. */
  @IsOptional()
  @IsInt({ message: 'จำนวนส่วนไม่ถูกต้อง' })
  @Min(1, { message: 'จำนวนส่วนไม่ถูกต้อง' })
  @Max(400, { message: 'จำนวนส่วนไม่ถูกต้อง' })
  split?: number;

  @IsOptional()
  @IsInt({ message: 'ส่วนที่ขอไม่ถูกต้อง' })
  @Min(1, { message: 'ส่วนที่ขอไม่ถูกต้อง' })
  @Max(400, { message: 'ส่วนที่ขอไม่ถูกต้อง' })
  part?: number;
}
