import { IsIn, IsMongoId, IsOptional, IsString } from 'class-validator';

export class ConfigsDto {
  @IsMongoId()
  @IsOptional()
  cityId?: string;

  @IsString()
  @IsOptional()
  amountDeliverys?: string;

  // Compatibilidade com clientes que enviam o valor booleano como string.
  @IsIn([true, false, 'true', 'false'])
  @IsOptional()
  blockDeliverys?: boolean | 'true' | 'false';
}
