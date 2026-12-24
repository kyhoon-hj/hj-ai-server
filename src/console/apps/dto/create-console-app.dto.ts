import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class CreateConsoleAppDto {
  @ApiPropertyOptional({ description: '일반 및 Works 채팅 API 사용 허용' })
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  chatEnabled?: boolean;

  @ApiProperty({ example: 'Customer Support' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  appname!: string;

  @ApiPropertyOptional({ example: '고객 문의용 RAG 애플리케이션' })
  @IsString()
  @MaxLength(1000)
  @IsOptional()
  remark?: string;
}
