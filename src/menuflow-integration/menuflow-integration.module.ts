import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DeliveryEntity, UserEntity } from '../database/entities';
import { DeliveryModule } from '../delivery/delivery.module';
import { MenuFlowIntegrationController } from './menuflow-integration.controller';
import { MenuFlowIntegrationGuard } from './menuflow-integration.guard';
import { MenuFlowIntegrationService } from './menuflow-integration.service';
import { MenuFlowRouteModule } from './menuflow-route.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([UserEntity, DeliveryEntity]),
    forwardRef(() => DeliveryModule),
    MenuFlowRouteModule,
  ],
  controllers: [MenuFlowIntegrationController],
  providers: [
    MenuFlowIntegrationService,
    MenuFlowIntegrationGuard,
  ],
})
export class MenuFlowIntegrationModule {}
