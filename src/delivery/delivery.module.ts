import { Module, forwardRef } from '@nestjs/common';
import { DeliveryController } from './delivery.controller';
import { DeliveryService } from './delivery.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  CityEntity,
  DeliveryEntity,
  LogEntity,
  UserEntity,
} from '../database/entities';
import { OrdersGateway } from '../gateway/orders.gateway';
import { IfoodModule } from '../ifood/ifood.module';
import { MenuFlowStatusSyncService } from '../menuflow-integration/menuflow-status-sync.service';
import { RegionsModule } from '../regions/regions.module';
import { MenuFlowRouteModule } from '../menuflow-integration/menuflow-route.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      UserEntity,
      DeliveryEntity,
      LogEntity,
      CityEntity,
    ]),
    forwardRef(() => IfoodModule),
    RegionsModule,
    MenuFlowRouteModule,
  ],
  controllers: [DeliveryController],
  providers: [DeliveryService, OrdersGateway, MenuFlowStatusSyncService],
  exports: [DeliveryService, OrdersGateway, MenuFlowStatusSyncService],
})
export class DeliveryModule {}
