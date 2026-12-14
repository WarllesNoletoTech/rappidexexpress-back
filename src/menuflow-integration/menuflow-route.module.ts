import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MenuFlowRouteEntity } from '../database/entities/menuflow-route.entity';
import { MenuFlowRouteService } from './menuflow-route.service';
@Module({imports:[TypeOrmModule.forFeature([MenuFlowRouteEntity])],providers:[MenuFlowRouteService],exports:[MenuFlowRouteService]})
export class MenuFlowRouteModule {}
