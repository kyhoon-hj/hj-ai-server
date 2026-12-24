import { Module } from '@nestjs/common';
import { AppInfoModule } from '../../app-info/app-info.module';
import { AppkeyGuard } from '../../common/guards/appkey.guard';
import { KnowledgeModule } from '../../knowledge/knowledge.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { ConsoleSecurityModule } from '../security/console-security.module';
import { ConsoleAppsController } from './console-apps.controller';
import { ConsoleAppsService } from './console-apps.service';
import { ConsoleCredentialsService } from './console-credentials.service';
import { ConsoleDevelopmentFixtureService } from './console-development-fixture.service';
import { ConsoleModelSettingsController } from './console-model-settings.controller';
import { ConsoleModelSettingsModule } from './console-model-settings.module';

@Module({
  imports: [
    PrismaModule,
    AppInfoModule,
    ConsoleSecurityModule,
    ConsoleModelSettingsModule,
    KnowledgeModule,
  ],
  controllers: [ConsoleAppsController, ConsoleModelSettingsController],
  providers: [
    AppkeyGuard,
    ConsoleAppsService,
    ConsoleCredentialsService,
    ConsoleDevelopmentFixtureService,
  ],
})
export class ConsoleAppsModule {}
