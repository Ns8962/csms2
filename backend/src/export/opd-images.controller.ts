import { Body, Controller, Get, HttpCode, Param, Post, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { type AuthUser, CurrentUser, RequestIp } from '../common/auth/auth-user.js';
import { Public } from '../common/auth/public.decorator.js';
import { OpdImagesDto } from './export.dto.js';
import { OpdImagesService } from './opd-images.service.js';

/**
 * Export รูป OPD, in three steps (see OpdImagesService). The download itself is a plain link the browser opens, so it can
 * save a file of any size straight to disk; a link cannot carry the login header, so the second step hands out a one-time
 * ticket that is valid for two minutes and is the only credential of that link.
 */
@Controller('export/opd-images')
export class OpdImagesController {
  constructor(private readonly opd: OpdImagesService) {}

  /** How many patients / pages / bytes the request would export, before anything is downloaded. */
  @Post('plan')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async plan(@Body() dto: OpdImagesDto) {
    return { success: true, ...(await this.opd.plan(dto)) };
  }

  /** Checks the request and returns the one-time ticket for the download link. */
  @Post('ticket')
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  ticket(@Body() dto: OpdImagesDto, @CurrentUser() user: AuthUser, @RequestIp() requestIp: string) {
    return { success: true, ...this.opd.createTicket(dto, { user, requestIp }) };
  }

  /** The ZIP, streamed. Answers with a small page of text (not JSON) when it cannot start: it is shown inside the browser's download frame. */
  @Public()
  @Get('download/:ticket')
  @Throttle({ default: { limit: 40, ttl: 60_000 } })
  async download(@Param('ticket') ticket: string, @Res() res: Response): Promise<void> {
    await this.opd.download(ticket, res);
  }
}
