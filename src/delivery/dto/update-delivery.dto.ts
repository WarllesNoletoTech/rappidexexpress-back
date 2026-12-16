import { IsBoolean, IsEnum, IsIn, IsOptional, IsString } from 'class-validator';
import {
  StatusDelivery,
  PaymentType,
} from '../../shared/constants/enums.constants';

export class UpdateDeliveryDto {
  @IsString()
  @IsOptional()
  clientName?: string;

  @IsString()
  @IsOptional()
  clientPhone?: string;

  @IsString()
  @IsOptional()
  clientLocation?: string;

  @IsEnum(StatusDelivery)
  @IsOptional()
  status?: StatusDelivery;

  @IsString()
  @IsOptional()
  establishmentId?: string;

  @IsString()
  @IsOptional()
  motoboyId?: string;

  // Explicit administrative acknowledgement, not a persisted delivery field.
  @IsIn(['CONFIRMO_TRANSFERENCIA_FISICA_SE_COLETADO'])
  @IsOptional()
  ifoodHandoffConfirmation?: string;

  @IsString()
  @IsOptional()
  value?: string;

  @IsString()
  @IsOptional()
  soda?: string;

  @IsString()
  @IsOptional()
  observation?: string;

  @IsString()
  @IsOptional()
  destinationObservation?: string;

  @IsBoolean()
  @IsOptional()
  destinationObservationConfirmed?: boolean;

  @IsString()
  @IsOptional()
  deliveryCode?: string;

  @IsOptional()
  @IsIn(['ENTREGUE_AO_CLIENTE'])
  ifoodLocalConfirmation?: string;

  @IsEnum(PaymentType)
  @IsOptional()
  payment?: PaymentType;
}
