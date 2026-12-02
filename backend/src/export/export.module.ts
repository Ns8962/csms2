import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { ClinicModule } from '../clinic/clinic.module.js';
import { ExportController } from './export.controller.js';
import { ExportService } from './export.service.js';
import { OpdImagesController } from './opd-images.controller.js';
import { OpdImagesService } from './opd-images.service.js';

@Module({
  imports: [ClinicModule, AuditModule],
  controllers: [ExportController, OpdImagesController],
  providers: [ExportService, OpdImagesService],
})
export class ExportModule {}
