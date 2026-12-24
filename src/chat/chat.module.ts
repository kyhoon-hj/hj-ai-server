import { Module } from '@nestjs/common';
import { AppInfoModule } from '../app-info/app-info.module';
import { BedrockModule } from '../bedrock/bedrock.module';
import { ChatController, WorksChatController } from './chat.controller';
import { ChatService } from './chat.service';

@Module({
  imports: [AppInfoModule, BedrockModule],
  controllers: [ChatController, WorksChatController],
  providers: [ChatService],
})
export class ChatModule {}
