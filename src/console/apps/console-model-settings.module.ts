import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import { ConsoleModelSettingsService } from './console-model-settings.service';

@Module({
  imports: [ConfigModule, PrismaModule],
  providers: [ConsoleModelSettingsService],
  exports: [ConsoleModelSettingsService],
})
export class ConsoleModelSettingsModule {}
