import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { BedrockService } from '../bedrock/bedrock.service';
import type { AppkeyRequest } from '../common/guards/appkey.guard';
import type { ChatTurnDto } from './chat.dto';

@Injectable()
export class ChatService {
  constructor(private readonly bedrock: BedrockService) {}

  turn(dto: ChatTurnDto, request: AppkeyRequest) {
    const app = request.appInfo;
    if (app?.chatEnabled !== true) {
      throw new ForbiddenException({ code: 'CHAT_ACCESS_DENIED' });
    }

    const messages: ChatTurnDto['messages'] = [];
    let length = 0;
    for (const { role, text } of dto.messages) {
      length += text.length;
      const previous = messages.at(-1);
      // Works splits consecutive parts of the same turn without separators.
      if (previous?.role === role) previous.text += text;
      else messages.push({ role, text });
    }

    if (length > 24000) {
      throw new BadRequestException({ code: 'CHAT_INPUT_TOO_LARGE' });
    }
    if (
      messages[0]?.role !== 'user' ||
      messages.at(-1)?.role !== 'user' ||
      messages.some(({ text }) => !text.trim())
    ) {
      throw new BadRequestException({ code: 'CHAT_MESSAGES_INVALID' });
    }

    return this.bedrock.generateChatTurn(
      messages,
      app,
      dto.requestId ?? request.correlationId ?? randomUUID(),
      request.abortSignal,
    );
  }
}
