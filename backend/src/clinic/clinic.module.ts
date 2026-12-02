import { Module } from '@nestjs/common';
import { ClinicConnectionService } from './clinic-connection.service.js';
import { ClinicFilesService } from './clinic-files.service.js';
import { ClinicPatientsService } from './clinic-patients.service.js';
import { ClinicController } from './clinic.controller.js';

@Module({
  controllers: [ClinicController],
  providers: [ClinicConnectionService, ClinicPatientsService, ClinicFilesService],
  exports: [ClinicConnectionService, ClinicPatientsService, ClinicFilesService],
})
export class ClinicModule {}
