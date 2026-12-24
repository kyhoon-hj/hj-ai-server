import {
  Body,
  Controller,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { AppkeyGuard, type AppkeyRequest } from '../common/guards/appkey.guard';
import {
  ChatReplyDto,
  ChatTurnDto,
  WORKS_CHAT_VERSION,
  WorksChatReplyDto,
  WorksChatTurnDto,
} from './chat.dto';
import { ChatService } from './chat.service';

@ApiTags('chat')
@ApiSecurity('appkey')
@UseGuards(AppkeyGuard)
@Controller('chat/v1')
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Post('turns')
  @HttpCode(200)
  @ApiOperation({ summary: '앱 권한을 사용해 공용 텍스트 대화를 처리합니다.' })
  @ApiOkResponse({ type: ChatReplyDto })
  async turn(@Body() dto: ChatTurnDto, @Req() request: AppkeyRequest) {
    return Object.assign(
      new ChatReplyDto(),
      await this.chat.turn(dto, request),
    );
  }
}

@ApiTags('chat')
@ApiSecurity('appkey')
@UseGuards(AppkeyGuard)
@Controller('works-agent/v1')
export class WorksChatController {
  constructor(private readonly chat: ChatService) {}

  @Post('turns')
  @HttpCode(200)
  @ApiOperation({ summary: 'Works의 텍스트 대화 계약을 처리합니다.' })
  @ApiOkResponse({ type: WorksChatReplyDto })
  async turn(
    @Body() dto: WorksChatTurnDto,
    @Req() request: AppkeyRequest,
  ): Promise<WorksChatReplyDto> {
    const reply = await this.chat.turn(dto, request);
    // Preserve the exact response schema expected by the Works client.
    return Object.assign(new WorksChatReplyDto(), {
      ...reply,
      contractVersion: WORKS_CHAT_VERSION,
      kind: 'message',
      proposals: [],
    } as const);
  }
}
