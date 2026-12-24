import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  Equals,
  IsArray,
  IsDefined,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export const WORKS_CHAT_VERSION = 'works-agent-v1';

class ChatMessageDto {
  @ApiProperty({ enum: ['user', 'assistant'] })
  @IsIn(['user', 'assistant'])
  role!: 'user' | 'assistant';

  @ApiProperty({ maxLength: 4000, example: '안녕하세요.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  text!: string;
}

class ChatMessagesDto {
  @ApiProperty({ type: [ChatMessageDto], minItems: 1, maxItems: 21 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(21)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ChatMessageDto)
  messages!: ChatMessageDto[];
}

export class ChatTurnDto extends ChatMessagesDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsUUID()
  requestId?: string;
}

class WorksChatContextDto {
  @ApiProperty({ pattern: '^[a-f0-9]{64}$' })
  @Matches(/^[a-f0-9]{64}$/)
  tenantRef!: string;

  @ApiProperty({ pattern: '^[a-f0-9]{64}$' })
  @Matches(/^[a-f0-9]{64}$/)
  projectRef!: string;

  @ApiProperty({ example: 'ko-KR', maxLength: 35 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(35)
  locale!: string;

  @ApiProperty({ example: 'Asia/Seoul', maxLength: 100 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  timeZone!: string;

  @ApiProperty({ example: 'requests', maxLength: 100 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  currentView!: string;

  @ApiProperty({ type: [String], maxItems: 0, example: [] })
  @IsArray()
  @ArrayMaxSize(0)
  capabilities!: [];
}

export class WorksChatTurnDto extends ChatMessagesDto {
  @ApiProperty({ enum: [WORKS_CHAT_VERSION] })
  @Equals(WORKS_CHAT_VERSION)
  contractVersion!: typeof WORKS_CHAT_VERSION;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  requestId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  sessionRef!: string;

  @ApiProperty({ type: WorksChatContextDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => WorksChatContextDto)
  context!: WorksChatContextDto;

  @ApiProperty({ type: [Object], maxItems: 0, example: [] })
  @IsArray()
  @ArrayMaxSize(0)
  toolResults!: [];
}

class ChatUsageDto {
  @ApiProperty({ minimum: 0 })
  inputTokens!: number;

  @ApiProperty({ minimum: 0 })
  outputTokens!: number;

  @ApiProperty({ minimum: 0 })
  totalTokens!: number;
}

export class ChatReplyDto {
  @ApiProperty({ format: 'uuid' })
  requestId!: string;

  @ApiProperty({ minLength: 1, maxLength: 8000 })
  message!: string;

  @ApiPropertyOptional({ type: ChatUsageDto })
  usage?: ChatUsageDto;
}

export class WorksChatReplyDto extends ChatReplyDto {
  @ApiProperty({ enum: [WORKS_CHAT_VERSION] })
  contractVersion!: typeof WORKS_CHAT_VERSION;

  @ApiProperty({ enum: ['message'] })
  kind!: 'message';

  @ApiProperty({ type: [Object], maxItems: 0, example: [] })
  proposals!: [];
}
