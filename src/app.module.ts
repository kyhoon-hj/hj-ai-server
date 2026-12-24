import { MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { AwsMetricsInterceptor } from './common/http/aws-metrics.interceptor';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AmanoAuthModule } from './amano/amano-auth.module';
import { AppInfoModule } from './app-info/app-info.module';
import { BedrockModule } from './bedrock/bedrock.module';
import { ChatModule } from './chat/chat.module';
import { ConversationModule } from './conversation/conversation.module';
import { ConsoleSecurityModule } from './console/security/console-security.module';
import { ConsoleAppsModule } from './console/apps/console-apps.module';
import { ConsoleUsageModule } from './console/usage/console-usage.module';
import { ConsoleRequestLogsModule } from './console/request-logs/console-request-logs.module';
import { ConsoleAuditModule } from './console/audit/console-audit.module';
import { ConsoleKnowledgeModule } from './console/knowledge/console-knowledge.module';
import { ConsoleMembersModule } from './console/members/console-members.module';
import { FamilyKnowledgeModule } from './family-knowledge/family-knowledge.module';
import { KnowledgeModule } from './knowledge/knowledge.module';
import { StorageModule } from './storage/storage.module';
import { TestTableModule } from './test-table/test-table.module';
import { CorrelationIdMiddleware } from './common/http/correlation-id.middleware';
import { StructuredHttpExceptionFilter } from './common/http/structured-http-exception.filter';
import { validateEnvironment } from './config/environment';
import { HealthModule } from './health/health.module';
import { SecurityModule } from './security/security.module';
import { AwsRequestShutdownService } from './common/aws/aws-request-control';
import { RequestAbortMiddleware } from './common/http/request-abort.middleware';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnvironment }),
    ConsoleSecurityModule,
    HealthModule,
    SecurityModule,
    AppInfoModule,
    AmanoAuthModule,
    BedrockModule,
    ChatModule,
    ConversationModule,
    ConsoleAppsModule,
    ConsoleUsageModule,
    ConsoleRequestLogsModule,
    ConsoleAuditModule,
    ConsoleKnowledgeModule,
    ConsoleMembersModule,
    FamilyKnowledgeModule,
    KnowledgeModule,
    StorageModule,
    TestTableModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    AwsRequestShutdownService,
    { provide: APP_INTERCEPTOR, useClass: AwsMetricsInterceptor },
    {
      provide: APP_FILTER,
      useClass: StructuredHttpExceptionFilter,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(RequestAbortMiddleware, CorrelationIdMiddleware)
      .forRoutes('*');
  }
}
