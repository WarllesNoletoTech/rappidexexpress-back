import { Body, Controller, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { MenuFlowDeliveryDto, MenuFlowIfoodDto, MenuFlowBindingsDto } from './menuflow-integration.dto';
import { MenuFlowIntegrationGuard } from './menuflow-integration.guard';
import { MenuFlowIntegrationService } from './menuflow-integration.service';

@Controller('integrations/menuflow')
@UseGuards(MenuFlowIntegrationGuard)
export class MenuFlowIntegrationController {
  constructor(private readonly integration: MenuFlowIntegrationService) {}

  @Post('companies/status')
  @HttpCode(200)
  bindings(@Body() body:MenuFlowBindingsDto){return this.integration.bindings(body.stores);}

  @Post('ifood/sync')
  syncIfood(@Body() body: MenuFlowIfoodDto) {
    return this.integration.syncIfood(body);
  }

  @Post('deliveries')
  createDelivery(@Body() body: MenuFlowDeliveryDto) {
    return this.integration.createDelivery(body);
  }

  @Post('deliveries/:menuFlowOrderId/release')
  releaseDelivery(@Param('menuFlowOrderId') orderId: string) {
    return this.integration.releaseDelivery(orderId);
  }

  @Post('deliveries/:menuFlowOrderId/cancel')
  cancelDelivery(@Param('menuFlowOrderId') orderId: string) {
    return this.integration.cancelDelivery(orderId);
  }
}
