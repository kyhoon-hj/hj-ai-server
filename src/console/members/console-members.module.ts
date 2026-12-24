import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { ConsoleSecurityModule } from '../security/console-security.module';
import { ConsoleMembersController } from './console-members.controller';
import { ConsoleMembersService } from './console-members.service';
import { WorksCompanyDirectoryService } from './works-company-directory.service';

@Module({
  imports: [PrismaModule, ConsoleSecurityModule],
  controllers: [ConsoleMembersController],
  providers: [ConsoleMembersService, WorksCompanyDirectoryService],
})
export class ConsoleMembersModule {}
