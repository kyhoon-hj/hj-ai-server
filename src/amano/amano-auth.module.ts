import { Module } from '@nestjs/common';
import { AppInfoModule } from '../app-info/app-info.module';
import { BedrockModule } from '../bedrock/bedrock.module';
import { ConsoleModelSettingsModule } from '../console/apps/console-model-settings.module';
import { ConsoleSecurityModule } from '../console/security/console-security.module';
import { UsageQuotaModule } from '../usage-quota/usage-quota.module';
import { ConsolePoliciesController } from './console-policies.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { AmanoAuthController } from './amano-auth.controller';
import { AmanoFaqController } from './amano-faq.controller';
import { AmanoDeskExecution } from './amano-desk-execution';
import { AmanoInquiryController } from './amano-inquiry.controller';
import { AmanoGenerationController } from './amano-generation.controller';
import { AmanoPolicyAdminController } from './amano-policy-admin.controller';
import { AmanoPolicyAdminService } from './amano-policy-admin.service';
import { AmanoPolicyRegistry } from './amano-policy-registry';
import { AmanoOperationsService } from './amano-operations.service';
import { AmanoConsoleGeneration } from './amano-console-generation';
import { AmanoSyntheticModel } from './amano-synthetic-model';
import {
  AmanoPolicyController,
  AmanoPolicyFixture,
} from './amano-policy.controller';
import { AmanoScopeClient } from './amano-scope-client';
import { AmanoScopeGuard } from './amano-scope.guard';

@Module({
  imports: [
    AppInfoModule,
    PrismaModule,
    ConsoleSecurityModule,
    ConsoleModelSettingsModule,
    BedrockModule,
    UsageQuotaModule,
  ],
  controllers: [
    AmanoAuthController,
    AmanoFaqController,
    AmanoInquiryController,
    AmanoPolicyController,
    AmanoGenerationController,
    AmanoPolicyAdminController,
    ConsolePoliciesController,
  ],
  providers: [
    AmanoScopeClient,
    AmanoScopeGuard,
    AmanoPolicyFixture,
    AmanoPolicyRegistry,
    AmanoPolicyAdminService,
    AmanoOperationsService,
    AmanoConsoleGeneration,
    AmanoDeskExecution,
    AmanoSyntheticModel,
  ],
  exports: [AmanoScopeGuard],
})
export class AmanoAuthModule {}
